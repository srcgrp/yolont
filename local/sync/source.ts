import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import yaml from "js-yaml";
import { z } from "zod";
import { scanDiffForSecrets } from "../../src/checks/secrets.js";
import { parseGitAddress } from "../../src/forge/index.js";
import { loadConfig, saveConfig, type YolontConfig, type SourceConfig } from "../config/config.js";
import { DATA_DIR, bareHost, userProjectDir } from "../paths.js";
import { forgeFor } from "../forge.js";
import { SyncRecord, exportRecords, importRecords, projectKey, resetOwnRecords, sourceProjectDir, type ImportResult, type ResetResult, type ProjectKey, type SyncScope } from "./records.js";

/**
 * Memory repos ("sources"), git side. Yolont only ever runs the system `git`,
 * so the user's own credentials are used and Yolont never sees a token for these repos.
 */

export const MANIFEST = "yolont-source.yaml";
/** A memory repo started before the rename keeps its ethos-source.yaml (read and updated in place). */
const manifestFile = (dir: string) => (!existsSync(join(dir, MANIFEST)) && existsSync(join(dir, "ethos-source.yaml")) ? join(dir, "ethos-source.yaml") : join(dir, MANIFEST));
/** Shared per-project files a source can carry (setup.yaml stays personal, in the user dir). */
// Not rubric.yml: weights are personal (a team can still commit one to the repo's .yolont/).
export const SHARED_FILES = ["conventions.md", "zones.yaml", "zones.graph.json", "policy.yml"] as const;

// review (default on): members push to their own branch and open an MR; only `main` is read.
const Manifest = z.object({ projects: z.array(z.string()).default([]), review: z.boolean().default(true) });

/** A repo address for display: drops any `user:token@` from an https URL. */
export const displayUrl = (url: string) => url.replace(/^([a-z+]+:\/\/)[^@/]*@/i, "$1");

export const sourceDir = (name: string) => join(DATA_DIR, "sources", name);

export class GitError extends Error {}

/** git that never prompts: no credential questions in the middle of the TUI, no hang. */
export function git(dir: string, args: string[], timeoutMs = 60_000): Promise<string> {
  // GIT_OPTIONAL_LOCKS=0: read-only commands (the panel's 30 s `git status`) don't take index.lock,
  // so they can't make a running sync fail.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", dir, ...args], { env, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const lines = (stderr || err.message).trim().split("\n").filter(Boolean);
      // The host's reason ("remote: GitLab: … protected branches") beats git's closing "failed to push some refs".
      const why = lines.find((l) => /^remote:.*(protected|not allowed|denied|declined)/i.test(l)) ?? lines.at(-1) ?? "git failed";
      reject(new GitError((err as { killed?: boolean }).killed ? `timed out (git ${args[0]})` : why));
    });
  });
}

export function readManifest(dir: string): Set<ProjectKey> {
  const file = manifestFile(dir);
  if (!existsSync(file)) return new Set();
  const parsed = Manifest.safeParse(yaml.load(readFileSync(file, "utf8")) ?? {});
  return new Set(parsed.success ? parsed.data.projects.map((p) => p.toLowerCase()) : []);
}

/** Review mode: changes go through a merge request (the repo's `review:`; on unless it says false). */
export function reviewMode(dir: string): boolean {
  const file = manifestFile(dir);
  if (!existsSync(file)) return true;
  const parsed = Manifest.safeParse(yaml.load(readFileSync(file, "utf8")) ?? {});
  return parsed.success ? parsed.data.review : true;
}

/**
 * The mode the team's main has. Sync uses this, not the clone's file: a local edit can't take a
 * member out of review mode, so switching to direct push itself goes through a merge request.
 * Falls back to the clone before main has a manifest (a new, empty repo).
 */
async function teamReviewMode(dir: string, main: string): Promise<boolean> {
  let text: string | null = null;
  for (const name of [MANIFEST, "ethos-source.yaml"]) text ??= await git(dir, ["show", `origin/${main}:${name}`]).catch(() => null);
  if (text === null) return reviewMode(dir);
  const parsed = Manifest.safeParse(yaml.load(text) ?? {});
  return parsed.success ? parsed.data.review : true;
}

/** Sets `review:` in the clone's manifest; the next sync sends it (as a merge request while main says review: true). */
export function setReviewMode(dir: string, review: boolean): void {
  const file = manifestFile(dir);
  const current = existsSync(file) ? ((yaml.load(readFileSync(file, "utf8")) ?? {}) as Record<string, unknown>) : { projects: [] };
  writeFileSync(file, `# Yolont memory repo: the projects using it. review: true = members send changes as merge requests.\n${yaml.dump({ ...current, review })}`);
}

/** How you send: your own choice in config.yaml, else the team's default from main. */
async function effectiveReview(source: SourceConfig, dir: string, main: string): Promise<boolean> {
  return source.sending ? source.sending === "review" : teamReviewMode(dir, main);
}

/** For the wizard: your choice (null = the team's default) and that default. No network. */
export async function sendingMode(source: SourceConfig): Promise<{ mine: "review" | "direct" | null; team: boolean }> {
  const dir = sourceDir(source.name);
  return { mine: source.sending ?? null, team: await teamReviewMode(dir, await mainBranch(dir)) };
}

/** Saves your own sending mode for a repo (null = follow the team). Local only. */
export function setSending(name: string, sending: "review" | "direct" | null): void {
  const config = loadConfig();
  saveConfig({ ...config, sources: (config.sources ?? []).map((s) => (s.name !== name ? s : sending ? { ...s, sending } : (({ sending: _, ...rest }) => rest)(s))) });
}

function writeManifest(dir: string, projects: Set<ProjectKey>): void {
  const file = manifestFile(dir);
  const current = existsSync(file) ? ((yaml.load(readFileSync(file, "utf8")) ?? {}) as Record<string, unknown>) : { review: true };
  writeFileSync(file, `# Yolont memory repo: the projects using it. review: true = members send changes as merge requests.\n${yaml.dump({ ...current, projects: [...projects].sort() })}`);
}

/** The git host a memory repo lives on: `host` in config (for a local path), else from its address. */
export function sourceHost(source: Pick<SourceConfig, "url" | "host">): string | null {
  if (source.host) return bareHost(source.host);
  const a = parseGitAddress(source.url);
  return a ? bareHost(a.host) : null;
}

/** The memory repo's own project path on its host (for opening merge requests), if its address has one. */
const sourceRepoPath = (source: SourceConfig) => parseGitAddress(source.url)?.projectPath ?? null;

/** Your member id, created once: a readable name plus a random suffix so two "alex"es don't collide. */
export function ensureMember(config: YolontConfig, name = userInfo().username): YolontConfig {
  if (config.member) return config;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "member";
  return { ...config, member: { id: `${slug}-${randomBytes(2).toString("hex")}`, name } };
}

/**
 * Clones a memory repo (or initialises an empty one) and saves it in config. `host`: only for an
 * address with no host in it (a local path); otherwise it must match the address.
 */
export async function addSource(name: string, url: string, memberName?: string, host?: string): Promise<SourceConfig> {
  let config = loadConfig();
  const fromUrl = parseGitAddress(url)?.host;
  // An ssh address may use a host alias from ~/.ssh/config (git@github-personal:me/x.git): there
  // --host names the real host. An https address names its host itself.
  const ssh = !/^https?:\/\//i.test(url);
  if (host && fromUrl && bareHost(host) !== bareHost(fromUrl) && !ssh) throw new Error(`${displayUrl(url)} is on ${fromUrl}, not ${host}.`);
  if (!host && !fromUrl) throw new Error("Can't tell the git host from that address; pass --host <git host> (only projects on that host can use it).");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error("Source name: lowercase letters, digits and '-' only.");
  if ((config.sources ?? []).some((s) => s.name === name)) throw new Error(`A source named '${name}' already exists.`);
  const dir = sourceDir(name);
  if (existsSync(dir)) throw new Error(`${dir} already exists; remove it or pick another name.`);
  mkdirSync(join(DATA_DIR, "sources"), { recursive: true });
  await git(join(DATA_DIR, "sources"), ["clone", "--quiet", url, name], 120_000);
  config = ensureMember(config, memberName);
  saveConfig(config); // the commit below is signed with the member name
  if (!existsSync(manifestFile(dir))) {
    // An empty repo: the first commit goes straight to its main branch (there's nothing to review against).
    writeManifest(dir, new Set());
    await commit(dir, "yolont: start memory repo");
    await git(dir, ["push", "--quiet", "-u", "origin", "HEAD"]);
  }
  const source: SourceConfig = { name, url, projects: [], autoSync: true, ...(host && (!fromUrl || bareHost(host) !== bareHost(fromUrl)) ? { host: bareHost(host) } : {}) };
  saveConfig({ ...loadConfig(), sources: [...(loadConfig().sources ?? []), source] });
  return source;
}

async function commit(dir: string, message: string): Promise<boolean> {
  await git(dir, ["add", "-A"]);
  if (!(await git(dir, ["status", "--porcelain"])).trim()) return false;
  // Identity only for this commit, so it works on machines with no git user configured.
  const name = loadConfig().member?.name ?? "yolont";
  await git(dir, ["-c", `user.name=${name}`, "-c", "user.email=yolont@localhost", "commit", "--quiet", "-m", message]);
  return true;
}

/** A source by name; without a name only when there's exactly one, so data never goes to a guessed repo. */
export function getSource(name?: string): SourceConfig {
  const sources = loadConfig().sources ?? [];
  if (!name && sources.length > 1) throw new Error(`Several memory repos (${sources.map((s) => s.name).join(", ")}): pick one with --source <name>.`);
  const source = name ? sources.find((s) => s.name === name) : sources[0];
  if (!source) throw new Error(name ? `No source named '${name}'.` : "No team data repo yet: run `yolont source add <name> <git-url>`.");
  return source;
}

/** The memory repo you chose for a project (your config only; on the project's own host), if any. */
export function sourceFor(host: string, path: string): SourceConfig | undefined {
  const name = projectOwners()(projectKey(bareHost(host), path));
  return name ? getSource(name) : undefined;
}

/**
 * Which memory repo a project uses, for import, export, prompt memory and the panel (one rule for
 * all): only the one you chose for it, and only if it's on the project's git host. What a repo's
 * manifest lists never binds anything: memory repos switch, they never mix.
 */
export function projectOwners(sources: SourceConfig[] = loadConfig().sources ?? []): (key: ProjectKey) => string | null {
  return (key) => {
    const s = sources.find((r) => r.projects.some((p) => p.toLowerCase() === key));
    return s && sourceHost(s) === key.split("/")[0] ? s.name : null;
  };
}

/** Owner of a DB project row (null host = pre-host legacy row: local). */
export function ownerOfProject(db: DatabaseSync, projectId: number, owner: (key: ProjectKey) => string | null): string | null {
  const p = db.prepare(`SELECT forge_host, path_with_namespace FROM projects WHERE id = ?`).get(projectId) as { forge_host: string | null; path_with_namespace: string } | undefined;
  return p?.forge_host ? owner(projectKey(bareHost(p.forge_host), p.path_with_namespace)) : null;
}

/**
 * The source an insight belongs to: where it was imported from; for your own, where its project
 * (or, for a host-wide one, every evidence MR's project) is owned. `false` = evidence spans sources.
 */
export function insightSource(
  db: DatabaseSync,
  i: { origin?: string | null; project_id: number | null; evidence_mr_ids_json: string },
  owner: (key: ProjectKey) => string | null,
): string | null | false {
  if (i.origin) return i.origin;
  if (i.project_id != null) return ownerOfProject(db, i.project_id, owner);
  const mrProject = db.prepare(`SELECT project_id FROM merge_requests WHERE id = ?`);
  const ids = (JSON.parse(i.evidence_mr_ids_json) as number[]).map((id) => (mrProject.get(id) as { project_id: number } | undefined)?.project_id);
  const owners = new Set(ids.map((pid) => (pid == null ? null : ownerOfProject(db, pid, owner))));
  if (owners.size === 0) return null;
  return owners.size === 1 ? [...owners][0]! : false;
}

/** Where a project's conventions/zones/rubric live: its team data repo when shared, else the user dir. */
export function projectSettingsDir(host: string, path: string): string {
  const source = sourceFor(host, path);
  return source ? sourceProjectDir(sourceDir(source.name), projectKey(bareHost(host), path)) : userProjectDir(host, path);
}

/**
 * Stops using a project's memory repo: unbinds it and drops what was imported from that repo for
 * it (memory repos switch, they don't mix). Your own records stay; they're in the repo too.
 */
export function stopUsing(db: DatabaseSync, host: string, path: string): string | null {
  const key = projectKey(bareHost(host), path);
  const config = loadConfig();
  const source = (config.sources ?? []).find((s) => s.projects.some((p) => p.toLowerCase() === key));
  if (!source) return null;
  saveConfig({ ...config, sources: (config.sources ?? []).map((s) => (s.name === source.name ? { ...s, projects: s.projects.filter((p) => p.toLowerCase() !== key) } : s)) });
  // Re-import the projects still bound with prune: everything else from this repo goes.
  const after = getSource(source.name);
  if (loadConfig().member) importRecords(db, scopes(after).importScope, true);
  return source.name;
}

/**
 * Disconnects a memory repo on this machine only: its projects go back to your own memory, what
 * was imported from it is dropped, and its local clone is deleted. The repo itself (and what you
 * already sent to it) is untouched. `unsent` (from pendingToSend) is checked by the caller first.
 */
export function removeSource(db: DatabaseSync, name: string): void {
  const source = getSource(name);
  const config = loadConfig();
  saveConfig({ ...config, sources: (config.sources ?? []).filter((s) => s.name !== name) });
  // Nothing bound any more: an import with no projects + prune drops every row that came from it.
  if (config.member) importRecords(db, { dir: sourceDir(name), name, member: config.member.id, projects: new Set() }, true);
  db.prepare(`DELETE FROM sync_exported WHERE source = ?`).run(name);
  rmSync(sourceDir(source.name), { recursive: true, force: true });
}

/** Remembers that a project keeps your own memory only, so the wizard doesn't ask again. */
export function keepLocal(host: string, path: string, local = true): void {
  const key = projectKey(bareHost(host), path);
  const config = loadConfig();
  const list = new Set(config.localProjects ?? []);
  if (local) list.add(key);
  else list.delete(key);
  saveConfig({ ...config, localProjects: [...list].sort() });
}

export const isKeptLocal = (host: string, path: string) => (loadConfig().localProjects ?? []).includes(projectKey(bareHost(host), path));

/** Memory repos a project may use: the ones on its own git host. */
export const sourcesForHost = (host: string) => (loadConfig().sources ?? []).filter((s) => sourceHost(s) === bareHost(host));

/** Starts sharing a project through a source. Your own files are copied in unless the team already has that file. */
export async function shareProject(sourceName: string, host: string, path: string): Promise<{ copied: string[]; kept: string[] }> {
  const config = loadConfig();
  const source = getSource(sourceName);
  const key = projectKey(bareHost(host), path);
  if (sourceHost(source) !== bareHost(host)) throw new Error(`'${source.name}' is on ${sourceHost(source) ?? "an unknown host"}; ${key} is on ${bareHost(host)}. A project only uses a memory repo on its own git host.`);
  const other = (config.sources ?? []).find((s) => s.name !== source.name && s.projects.includes(key));
  if (other) throw new Error(`${key} uses '${other.name}'. Switch it in the Team data menu (or \`yolont source use\`); a project uses one memory repo at a time.`);
  const dir = sourceDir(source.name);
  const manifest = readManifest(dir);
  manifest.add(key);
  writeManifest(dir, manifest);

  const copied: string[] = [];
  const kept: string[] = [];
  const target = sourceProjectDir(dir, key);
  for (const f of SHARED_FILES) {
    const mine = join(userProjectDir(host, path), f);
    if (!existsSync(mine)) continue;
    if (existsSync(join(target, f))) kept.push(f);
    else {
      mkdirSync(target, { recursive: true });
      copyFileSync(mine, join(target, f));
      copied.push(f);
    }
  }
  if (!source.projects.includes(key)) saveConfig({ ...config, sources: (config.sources ?? []).map((s) => (s.name === source.name ? { ...s, projects: [...s.projects, key] } : s)) });
  keepLocal(host, path, false);
  return { copied, kept };
}

function scopes(source: SourceConfig): { exportScope: SyncScope; importScope: SyncScope } {
  const member = loadConfig().member?.id;
  if (!member) throw new Error("No member id in config; re-add the memory repo.");
  const dir = sourceDir(source.name);
  // Both directions: only the projects you chose this repo for (what its manifest lists binds nothing).
  const owner = projectOwners();
  const mine = new Set(source.projects.map((p) => p.toLowerCase()).filter((k) => owner(k) === source.name));
  return { exportScope: { dir, name: source.name, member, projects: mine }, importScope: { dir, name: source.name, member, projects: mine } };
}

export interface SourceStatus {
  name: string;
  /** Team commits not pulled yet. */
  incoming: number;
  /** Your records and shared-file edits not sent yet, plus unpushed commits. */
  outgoing: number;
  /** Review mode: files you sent that aren't merged into main yet. */
  waiting: number;
  error?: string;
}

// ---- review mode: your own branch + a merge request; only main is read ----

export const memberBranch = (member: string) => `yolont/${member}`;

/** The repo's main branch name, from the clone (no network). */
async function mainBranch(dir: string): Promise<string> {
  const head = await git(dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).catch(() => "");
  if (head.trim()) return head.trim().replace(/^origin\//, "");
  for (const b of ["main", "master"]) if (await git(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`]).then(() => true, () => false)) return b;
  return "main";
}

/**
 * Puts the clone where this mode works: review mode on your branch `yolont/<member>` (made from the
 * current HEAD, so nothing unsent is lost), always tracking main, so pulls rebase onto main.
 */
async function prepareBranch(dir: string, member: string, source: SourceConfig): Promise<{ review: boolean; main: string; branch: string }> {
  const main = await mainBranch(dir);
  const review = await effectiveReview(source, dir, main);
  const branch = memberBranch(member);
  if (review && (await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() !== branch) {
    const exists = await git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
    await git(dir, ["checkout", "--quiet", ...(exists ? [branch] : ["-b", branch])]);
  }
  if (await git(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${main}`]).then(() => true, () => false)) {
    await git(dir, ["branch", "--quiet", `--set-upstream-to=origin/${main}`]);
  }
  return { review, main, branch };
}

const count = async (dir: string, range: string) => Number((await git(dir, ["rev-list", "--count", range]).catch(() => "0")).trim()) || 0;
const remoteHas = (dir: string, branch: string) => git(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]).then(() => true, () => false);

/** Commits not on the remote yet: in review mode compared with your pushed branch. */
async function unpushed(dir: string, review: boolean, branch: string): Promise<number> {
  return review && (await remoteHas(dir, branch)) ? count(dir, `origin/${branch}..HEAD`) : count(dir, "@{u}..HEAD");
}

/** Files on your branch that main doesn't have yet (what your merge request carries). */
async function waitingFiles(dir: string): Promise<string[]> {
  return (await git(dir, ["diff", "--name-only", "@{u}...HEAD"]).catch(() => "")).split("\n").filter(Boolean);
}

export interface ReviewRequest {
  branch: string;
  target: string;
  /** The merge request's page, or a link to open one; null when the host is unknown. */
  url: string | null;
  /** Why it wasn't opened for you (no token, unknown host type, …). */
  note?: string;
  waiting: number;
}

/** What a merge request changes, for its description: what steers reviews first, in plain words. */
async function describeChanges(dir: string, files: string[], who: string): Promise<string> {
  const lines: string[] = [];
  let removed = 0;
  for (const rel of files) {
    if (!existsSync(join(dir, rel))) {
      removed++;
      continue;
    }
    if (!rel.includes("/records/")) {
      lines.push(`- shared file: \`${rel}\``);
      continue;
    }
    try {
      const r = SyncRecord.parse(JSON.parse(readFileSync(join(dir, rel), "utf8")));
      const at = "mr" in r ? `${r.mr.project.path} !${r.mr.iid}` : r.project?.path ?? r.host;
      const clip = (t: string) => (t.length > 140 ? `${t.slice(0, 140)}…` : t).replace(/\s+/g, " ");
      if (r.kind === "insight") lines.unshift(`- **memory** (${at}): ${clip(r.text)}`);
      else if (r.kind === "correction") lines.unshift(`- **correction** ${at} [${r.category ?? "overall"}] ${r.originalScore} → ${r.correctedScore}: ${clip(r.reason)}`);
      else if (r.kind === "vote") lines.push(`- vote ${r.vote} on "${clip(r.finding.issue)}" (${at})${r.note ? `: ${clip(r.note)}` : ""}`);
      else if (r.kind === "tag") lines.push(`- tag \`${r.tag}\` on "${clip(r.finding.issue)}" (${at})`);
      else lines.push(`- review ${at}: score ${r.finalScore}, ${r.findings.length} finding(s)`);
    } catch {
      lines.push(`- \`${rel}\``);
    }
  }
  if (removed) lines.push(`- removed ${removed} record(s)`);
  const shown = lines.slice(0, 60);
  if (lines.length > shown.length) shown.push(`- … and ${lines.length - shown.length} more`);
  return `Yolont memory update from **${who}**. Merging it makes these part of every member's reviews.\n\n${shown.join("\n")}\n`;
}

/** Opens (or updates) the merge request with your saved token for the repo's host; else a link. */
async function requestReview(source: SourceConfig, branch: string, target: string, description: string): Promise<{ url: string | null; note?: string }> {
  const host = sourceHost(source);
  const path = sourceRepoPath(source);
  if (!host || !path) return { url: null, note: `Sent to branch ${branch}; open a merge request into ${target} on the repo's git host.` };
  const config = loadConfig();
  const type = config.forges.find((f) => f.host === host)?.type ?? (host === "github.com" ? "github" : "gitlab");
  const link =
    type === "github"
      ? `https://${host}/${path}/compare/${encodeURIComponent(target)}...${encodeURIComponent(branch)}?expand=1`
      : `https://${host}/${path}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(branch)}&merge_request%5Btarget_branch%5D=${encodeURIComponent(target)}`;
  try {
    const forge = forgeFor(host);
    const who = config.member?.name ?? branch;
    const r = await forge.openOrUpdateChangeRequest(path, { sourceBranch: branch, targetBranch: target, title: `Yolont memory: ${who}`, description });
    return { url: r.url };
  } catch (err) {
    return { url: link, note: `Open the merge request yourself (${(err as Error).message})` };
  }
}

/** Test seam: how a merge request is opened. */
export type RequestReview = typeof requestReview;

/**
 * One git operation per repo at a time in this process: the panel's start sync, its button and an
 * after-review sync can overlap, and two git commands in one clone fight over its lock files.
 */
const queues = new Map<string, Promise<unknown>>();
function queued<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(name) ?? Promise.resolve()).catch(() => {}).then(fn);
  queues.set(name, next);
  return next;
}

/** Quick check for the wizard: fetch (short timeout) and count both directions. Never throws. */
export function checkSource(db: DatabaseSync, source: SourceConfig, timeoutMs = 15_000): Promise<SourceStatus> {
  return queued(source.name, () => checkNow(db, source, timeoutMs));
}

async function checkNow(db: DatabaseSync, source: SourceConfig, timeoutMs: number): Promise<SourceStatus> {
  const dir = sourceDir(source.name);
  try {
    await git(dir, ["fetch", "--quiet", "--prune"], timeoutMs);
    const { review, branch } = await prepareBranch(dir, member(), source);
    const incoming = await count(dir, "HEAD..@{u}");
    return { name: source.name, incoming, outgoing: await pendingNow(db, source, review, branch), waiting: review ? (await waitingFiles(dir)).length : 0 };
  } catch (err) {
    return { name: source.name, incoming: 0, outgoing: 0, waiting: 0, error: (err as Error).message };
  }
}

function member(): string {
  const id = loadConfig().member?.id;
  if (!id) throw new Error("No member id in config; re-add the memory repo.");
  return id;
}

async function pendingNow(db: DatabaseSync, source: SourceConfig, review: boolean, branch: string): Promise<number> {
  const dir = sourceDir(source.name);
  const { written, deleted } = exportRecords(db, scopes(source).exportScope, true);
  const dirty = (await git(dir, ["status", "--porcelain"]).catch(() => "")).split("\n").filter(Boolean).length;
  return written.length + deleted.length + dirty + (await unpushed(dir, review, branch));
}

/** Review mode: files you sent that main doesn't have yet (no network; as of the last fetch). */
export async function waitingForMerge(source: SourceConfig): Promise<number> {
  const dir = sourceDir(source.name);
  const onBranch = (await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim() === memberBranch(member());
  // Direct push: nothing waits, even while the clone still sits on your old review branch.
  return onBranch && (await effectiveReview(source, dir, await mainBranch(dir))) ? (await waitingFiles(dir)).length : 0;
}

/** What's waiting to be sent, without touching the network or the branch (for the menu and panel). */
export async function pendingToSend(db: DatabaseSync, source: SourceConfig): Promise<number> {
  const dir = sourceDir(source.name);
  const branch = memberBranch(member());
  const onBranch = (await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim() === branch;
  // The team's mode, not the branch: after a switch to direct push the clone stays on your old
  // review branch, and counting against its remote copy shows sent work as unsent.
  return pendingNow(db, source, onBranch && (await effectiveReview(source, dir, await mainBranch(dir))), branch);
}

async function pullRebase(dir: string): Promise<void> {
  try {
    // --prune: a merged-and-deleted review branch must not leave a stale lease for the next push.
    await git(dir, ["fetch", "--quiet", "--prune"], 120_000);
    await git(dir, ["pull", "--quiet", "--rebase", "--autostash"], 120_000);
  } catch (err) {
    await git(dir, ["rebase", "--abort"]).catch(() => {});
    throw new GitError(`Couldn't merge the team's changes (${(err as Error).message}). Nothing was lost; resolve it in ${dir} with git, then sync again.`);
  }
}

/**
 * Review mode: pull --rebase, and when that conflicts only on your own record files (e.g. main has
 * a squash-merged copy of them), rebuild your branch from main instead. Those files are derived
 * from the DB, so the next export writes them again; your unmerged edits of shared files are kept
 * (as working-tree changes). A real conflict on a shared file still stops with the message.
 * Returns true when it rebuilt (the caller must export again).
 */
async function pullOrRebuild(dir: string, member: string, main: string): Promise<boolean> {
  try {
    await pullRebase(dir);
    return false;
  } catch (err) {
    const base = (await git(dir, ["merge-base", "HEAD", `origin/${main}`]).catch(() => "")).trim();
    if (!base) throw err;
    const names = async (range: string[]) => (await git(dir, ["diff", "--name-only", ...range])).split("\n").filter(Boolean);
    const mine = await names([base, "HEAD"]);
    const theirs = new Set(await names([base, `origin/${main}`]));
    const own = (f: string) => f.includes(`/records/${member}/`);
    const shared = mine.filter((f) => !own(f));
    if (shared.some((f) => theirs.has(f))) throw err;
    const keep = shared.map((f) => ({ f, text: existsSync(join(dir, f)) ? readFileSync(join(dir, f)) : null }));
    await git(dir, ["reset", "--quiet", "--hard", `origin/${main}`]);
    for (const { f, text } of keep) {
      if (text === null) rmSync(join(dir, f), { force: true });
      else {
        mkdirSync(join(dir, f, ".."), { recursive: true });
        writeFileSync(join(dir, f), text);
      }
    }
    return true;
  }
}

/** Get the team's updates only. */
export function pullSource(db: DatabaseSync, source: SourceConfig): Promise<ImportResult> {
  return queued(source.name, async () => {
    const dir = sourceDir(source.name);
    const { review, main } = await prepareBranch(dir, member(), source);
    if (review) await pullOrRebuild(dir, member(), main);
    else await pullRebase(dir);
    return importRecords(db, scopes(source).importScope, true);
  });
}

export interface SyncResult extends ImportResult {
  sent: number;
  deletedShared: number;
  /** Review mode: where your changes wait for a maintainer. */
  review?: ReviewRequest;
}

/**
 * Send and get: export your records → gitleaks on exactly what would be pushed (fails closed)
 * → commit → pull --rebase onto main → import → push. Review mode pushes your own branch and
 * opens/updates its merge request; otherwise main (one retry if someone pushed in between).
 */
export function syncSource(db: DatabaseSync, source: SourceConfig, opts: { requestReview?: RequestReview } = {}): Promise<SyncResult> {
  return queued(source.name, () => syncNow(db, source, opts.requestReview ?? requestReview));
}

async function syncNow(db: DatabaseSync, source: SourceConfig, openReview: RequestReview, rebuilt = false): Promise<SyncResult> {
  const dir = sourceDir(source.name);
  const { review, main, branch } = await prepareBranch(dir, member(), source);
  const { exportScope, importScope } = scopes(source);
  const { written, deleted } = exportRecords(db, exportScope);
  await git(dir, ["add", "-A"]);
  const staged = await git(dir, ["diff", "--cached"]);
  if (staged.trim()) {
    const scan = await scanDiffForSecrets(staged);
    if (scan.scannerFailed || scan.findings.length > 0) {
      // Undo exactly what this export wrote, so a blocked record doesn't sit in the clone and
      // block every later sync; the DB row stays, and the next sync checks it again.
      await git(dir, ["reset", "--quiet"]);
      for (const rel of written) {
        const tracked = await git(dir, ["ls-files", "--", rel]);
        if (tracked.trim()) await git(dir, ["checkout", "--quiet", "--", rel]);
        else rmSync(join(dir, rel), { force: true });
      }
      for (const rel of deleted) await git(dir, ["checkout", "--quiet", "--", rel]).catch(() => {});
      db.prepare(`DELETE FROM sync_exported WHERE source = ? AND path IN (SELECT value FROM json_each(?))`).run(source.name, JSON.stringify(written));
      const why = scan.scannerFailed ? `gitleaks couldn't run (${scan.scannerError})` : `gitleaks flagged ${scan.findings.map((f) => `${f.ruleId} at line ${f.line}`).join(", ")}`;
      throw new Error(`Not sent: ${why}. Nothing left this machine. Remove or fix that review/memory in Yolont, then sync again.`);
    }
    await commit(dir, `yolont sync: ${loadConfig().member?.name ?? exportScope.member}`);
  }
  if (review) {
    // Rebuilt from main: export, scan and commit again on top of it (once).
    if ((await pullOrRebuild(dir, exportScope.member, main)) && !rebuilt) return syncNow(db, source, openReview, true);
  } else {
    await pullRebase(dir);
    // A sync never changes the team's default: an old commit of yours replayed by the rebase
    // (e.g. from review mode) must not flip main's `review:`. Keep what main says.
    const team = await teamReviewMode(dir, main);
    if (reviewMode(dir) !== team) {
      setReviewMode(dir, team);
      await commit(dir, "yolont: keep the team's sending mode");
    }
  }
  const imported = importRecords(db, importScope, true);
  const result: SyncResult = { ...imported, sent: written.length, deletedShared: deleted.length };
  if (review) {
    const files = await waitingFiles(dir);
    if (files.length === 0) return result; // everything you sent is merged
    // Your own branch, rebased onto main on every sync: a lease, not a blind force.
    if ((await unpushed(dir, true, branch)) > 0 || !(await remoteHas(dir, branch))) await git(dir, ["push", "--quiet", "--force-with-lease", "origin", `HEAD:refs/heads/${branch}`], 120_000);
    const request = await openReview(source, branch, main, await describeChanges(dir, files, loadConfig().member?.name ?? branch));
    return { ...result, review: { branch, target: main, waiting: files.length, ...request } };
  }
  const push = () => git(dir, ["push", "--quiet", "origin", `HEAD:refs/heads/${main}`], 120_000);
  try {
    await push();
  } catch {
    await pullRebase(dir);
    await push().catch((err: Error) => {
      throw new GitError(/protect/i.test(err.message) ? `${main} is protected, so you can't push to it: in the wizard, Memory repo → Sending → Through merge requests (or ask for push rights). (${err.message})` : err.message);
    });
  }
  return result;
}

export interface ResetSourceResult extends ResetResult, ImportResult {
  /** Review mode: your branch was emptied too, so its merge request shows no changes (close it). */
  branchReset?: string;
}

/**
 * Throws away everything of yours main doesn't have: unsent reviews, corrections, insights, votes,
 * tags and shared-file edits, plus whatever waits in your merge request. Nothing is sent; the clone
 * is reset to the freshly fetched main and the DB follows it. Fetch failing stops it (no stale reset).
 */
export function resetSource(db: DatabaseSync, source: SourceConfig): Promise<ResetSourceResult> {
  return queued(source.name, async () => {
    const dir = sourceDir(source.name);
    await git(dir, ["fetch", "--quiet", "--prune"], 120_000);
    // Junk first: an uncommitted edit would stop the branch checkout below.
    await git(dir, ["reset", "--quiet", "--hard"]);
    await git(dir, ["clean", "-fdq"]);
    const { review, main, branch } = await prepareBranch(dir, member(), source);
    await git(dir, ["reset", "--quiet", "--hard", `origin/${main}`]);
    await git(dir, ["clean", "-fdq"]);
    const { exportScope, importScope } = scopes(source);
    const reset = resetOwnRecords(db, exportScope);
    const imported = importRecords(db, importScope, true);
    let branchReset: string | undefined;
    if (review && (await remoteHas(dir, branch))) {
      await git(dir, ["push", "--quiet", "--force-with-lease", "origin", `HEAD:refs/heads/${branch}`], 120_000);
      branchReset = branch;
    }
    return { ...imported, ...reset, ...(branchReset ? { branchReset } : {}) };
  });
}

export const describeReset = (name: string, r: ResetSourceResult) =>
  `${name}: reset to main: discarded ${r.discarded}, reverted ${r.reverted}, restored ${r.restored}; got ${r.imported}${r.branchReset ? `; branch ${r.branchReset} emptied, close its merge request` : ""}`;

export interface SourceRun {
  name: string;
  result?: ImportResult & Partial<SyncResult>;
  error?: string;
}

/** Each repo in turn; one failing never stops the others (errors come back per repo). */
export async function syncAll(db: DatabaseSync, mode: "sync" | "pull", sources: SourceConfig[] = loadConfig().sources ?? []): Promise<SourceRun[]> {
  const out: SourceRun[] = [];
  for (const source of sources) {
    try {
      out.push({ name: source.name, result: mode === "sync" ? await syncSource(db, source) : await pullSource(db, source) });
    } catch (err) {
      out.push({ name: source.name, error: (err as Error).message });
    }
  }
  return out;
}

/** One line per repo, for terminals and logs. */
export function describeRun(r: SourceRun): string {
  if (r.error) return `${r.name}: not synced: ${r.error}`;
  const x = r.result!;
  const mr = x.review ? `; ${x.review.waiting} file(s) waiting for merge${x.review.url ? `: ${x.review.url}` : ""}${x.review.note ? ` (${x.review.note})` : ""}` : "";
  return `${r.name}: got ${x.imported}, removed ${x.removed}, restored ${x.restored}${x.sent !== undefined ? `, sent ${x.sent}, deleted ${x.deletedShared}` : ""}${x.rejected.length ? `, skipped ${x.rejected.length} misplaced file(s)` : ""}${mr}`;
}
