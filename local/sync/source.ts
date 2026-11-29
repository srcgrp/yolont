import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import yaml from "js-yaml";
import { z } from "zod";
import { scanDiffForSecrets } from "../../src/checks/secrets.js";
import { loadConfig, saveConfig, type EthosConfig, type SourceConfig } from "../config/config.js";
import { DATA_DIR, bareHost, userProjectDir } from "../paths.js";
import { exportRecords, importRecords, projectKey, sourceProjectDir, type ImportResult, type ProjectKey, type SyncScope } from "./records.js";

/**
 * Team data repos ("sources", TEAM_SYNC.md), git side. Ethos only ever runs the system `git`,
 * so the user's own credentials are used and Ethos never sees a token for these repos.
 */

export const MANIFEST = "ethos-source.yaml";
/** Shared per-project files a source can carry (setup.yaml stays personal, in the user dir). */
export const SHARED_FILES = ["conventions.md", "zones.yaml", "zones.graph.json", "rubric.yml"] as const;

const Manifest = z.object({ projects: z.array(z.string()).default([]) });

/** A repo address for display: drops any `user:token@` from an https URL. */
export const displayUrl = (url: string) => url.replace(/^([a-z+]+:\/\/)[^@/]*@/i, "$1");

export const sourceDir = (name: string) => join(DATA_DIR, "sources", name);

export class GitError extends Error {}

/** git that never prompts: no credential questions in the middle of the TUI, no hang. */
export function git(dir: string, args: string[], timeoutMs = 60_000): Promise<string> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", dir, ...args], { env, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const why = (stderr || err.message).trim().split("\n").filter(Boolean).at(-1) ?? "git failed";
      reject(new GitError((err as { killed?: boolean }).killed ? `timed out (git ${args[0]})` : why));
    });
  });
}

export function readManifest(dir: string): Set<ProjectKey> {
  const file = join(dir, MANIFEST);
  if (!existsSync(file)) return new Set();
  const parsed = Manifest.safeParse(yaml.load(readFileSync(file, "utf8")) ?? {});
  return new Set(parsed.success ? parsed.data.projects.map((p) => p.toLowerCase()) : []);
}

function writeManifest(dir: string, projects: Set<ProjectKey>): void {
  writeFileSync(join(dir, MANIFEST), `# Ethos team data. Projects shared here; each member also lists them in their own config.\n${yaml.dump({ projects: [...projects].sort() })}`);
}

/** Your member id, created once: a readable name plus a random suffix so two "alex"es don't collide. */
export function ensureMember(config: EthosConfig, name = userInfo().username): EthosConfig {
  if (config.member) return config;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "member";
  return { ...config, member: { id: `${slug}-${randomBytes(2).toString("hex")}`, name } };
}

/** Clones a team data repo (or initialises an empty one) and saves it in config. */
export async function addSource(name: string, url: string, memberName?: string): Promise<SourceConfig> {
  let config = loadConfig();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error("Source name: lowercase letters, digits and '-' only.");
  if ((config.sources ?? []).some((s) => s.name === name)) throw new Error(`A source named '${name}' already exists.`);
  const dir = sourceDir(name);
  if (existsSync(dir)) throw new Error(`${dir} already exists; remove it or pick another name.`);
  mkdirSync(join(DATA_DIR, "sources"), { recursive: true });
  await git(join(DATA_DIR, "sources"), ["clone", "--quiet", url, name], 120_000);
  if (!existsSync(join(dir, MANIFEST))) {
    writeManifest(dir, new Set());
    await commit(dir, "ethos: start team data");
    await git(dir, ["push", "--quiet", "-u", "origin", "HEAD"]);
  }
  config = ensureMember(config, memberName);
  const source = { name, url, projects: [] };
  saveConfig({ ...config, sources: [...(config.sources ?? []), source] });
  return source;
}

async function commit(dir: string, message: string): Promise<boolean> {
  await git(dir, ["add", "-A"]);
  if (!(await git(dir, ["status", "--porcelain"])).trim()) return false;
  // Identity only for this commit, so it works on machines with no git user configured.
  const name = loadConfig().member?.name ?? "ethos";
  await git(dir, ["-c", `user.name=${name}`, "-c", "user.email=ethos@localhost", "commit", "--quiet", "-m", message]);
  return true;
}

/** A source by name; without a name only when there's exactly one, so data never goes to a guessed repo. */
export function getSource(name?: string): SourceConfig {
  const sources = loadConfig().sources ?? [];
  if (!name && sources.length > 1) throw new Error(`Several team data repos (${sources.map((s) => s.name).join(", ")}): pick one with --source <name>.`);
  const source = name ? sources.find((s) => s.name === name) : sources[0];
  if (!source) throw new Error(name ? `No source named '${name}'.` : "No team data repo yet: run `ethos source add <name> <git-url>`.");
  return source;
}

/** The source a project is shared through (bound in your config and in the repo's manifest), if any. */
export function sourceFor(host: string, path: string): SourceConfig | undefined {
  const key = projectKey(bareHost(host), path);
  return (loadConfig().sources ?? []).find((s) => s.projects.includes(key) && readManifest(sourceDir(s.name)).has(key));
}

/**
 * Which source owns a project, for import, prompt memory and the panel filter (one rule for all):
 * the source you bound it to (only while that repo still lists it), else the only connected
 * source whose manifest lists it, else null (local). Two repos listing an unbound project: local,
 * so neither can write into it.
 */
export function projectOwners(sources: SourceConfig[] = loadConfig().sources ?? []): (key: ProjectKey) => string | null {
  const repos = sources.map((s) => ({ name: s.name, bound: new Set(s.projects.map((p) => p.toLowerCase())), listed: readManifest(sourceDir(s.name)) }));
  return (key) => {
    const mine = repos.find((r) => r.bound.has(key));
    if (mine) return mine.listed.has(key) ? mine.name : null;
    const listing = repos.filter((r) => r.listed.has(key));
    return listing.length === 1 ? listing[0]!.name : null;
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

/** Starts sharing a project through a source. Your own files are copied in unless the team already has that file. */
export async function shareProject(sourceName: string, host: string, path: string): Promise<{ copied: string[]; kept: string[] }> {
  const config = loadConfig();
  const source = getSource(sourceName);
  const key = projectKey(bareHost(host), path);
  const other = (config.sources ?? []).find((s) => s.name !== source.name && s.projects.includes(key));
  if (other) throw new Error(`${key} is already shared through '${other.name}'. A project goes to one team data repo only.`);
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
  return { copied, kept };
}

function scopes(source: SourceConfig): { exportScope: SyncScope; importScope: SyncScope } {
  const member = loadConfig().member?.id;
  if (!member) throw new Error("No member id in config; re-add the source.");
  const dir = sourceDir(source.name);
  const manifest = readManifest(dir);
  const mine = new Set(source.projects.map((p) => p.toLowerCase()).filter((p) => manifest.has(p)));
  // Import only what this source owns: a repo listing a project you share elsewhere gets nothing in.
  const owner = projectOwners();
  const owned = new Set([...manifest].filter((k) => owner(k) === source.name));
  return { exportScope: { dir, name: source.name, member, projects: mine }, importScope: { dir, name: source.name, member, projects: owned } };
}

export interface SourceStatus {
  name: string;
  /** Team commits not pulled yet. */
  incoming: number;
  /** Your records and shared-file edits not sent yet, plus unpushed commits. */
  outgoing: number;
  error?: string;
}

/** Quick check for the wizard: fetch (short timeout) and count both directions. Never throws. */
export async function checkSource(db: DatabaseSync, source: SourceConfig, timeoutMs = 15_000): Promise<SourceStatus> {
  const dir = sourceDir(source.name);
  try {
    await git(dir, ["fetch", "--quiet"], timeoutMs);
    const incoming = Number((await git(dir, ["rev-list", "--count", "HEAD..@{u}"])).trim());
    const ahead = Number((await git(dir, ["rev-list", "--count", "@{u}..HEAD"])).trim());
    const dirty = (await git(dir, ["status", "--porcelain"])).split("\n").filter(Boolean).length;
    const { written, deleted } = exportRecords(db, scopes(source).exportScope, true);
    return { name: source.name, incoming, outgoing: ahead + dirty + written.length + deleted.length };
  } catch (err) {
    return { name: source.name, incoming: 0, outgoing: 0, error: (err as Error).message };
  }
}

/** What's waiting to be sent, without touching the network (for the menu, after a review). */
export async function pendingToSend(db: DatabaseSync, source: SourceConfig): Promise<number> {
  const dir = sourceDir(source.name);
  const { written, deleted } = exportRecords(db, scopes(source).exportScope, true);
  const dirty = (await git(dir, ["status", "--porcelain"]).catch(() => "")).split("\n").filter(Boolean).length;
  const ahead = Number((await git(dir, ["rev-list", "--count", "@{u}..HEAD"]).catch(() => "0")).trim()) || 0;
  return written.length + deleted.length + dirty + ahead;
}

async function pullRebase(dir: string): Promise<void> {
  try {
    await git(dir, ["pull", "--quiet", "--rebase", "--autostash"], 120_000);
  } catch (err) {
    await git(dir, ["rebase", "--abort"]).catch(() => {});
    throw new GitError(`Couldn't merge the team's changes (${(err as Error).message}). Nothing was lost; resolve it in ${dir} with git, then sync again.`);
  }
}

/** Get the team's updates only. */
export async function pullSource(db: DatabaseSync, source: SourceConfig): Promise<ImportResult> {
  await pullRebase(sourceDir(source.name));
  return importRecords(db, scopes(source).importScope, true);
}

export interface SyncResult extends ImportResult {
  sent: number;
  deletedShared: number;
}

/**
 * Send and get: export your records → gitleaks on exactly what would be pushed (fails closed)
 * → commit → pull --rebase → import → push (one retry if someone pushed in between).
 */
export async function syncSource(db: DatabaseSync, source: SourceConfig): Promise<SyncResult> {
  const dir = sourceDir(source.name);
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
      throw new Error(`Not sent: ${why}. Nothing left this machine. Remove or fix that review/memory in Ethos, then sync again.`);
    }
    await commit(dir, `ethos sync: ${loadConfig().member?.name ?? exportScope.member}`);
  }
  await pullRebase(dir);
  const imported = importRecords(db, importScope, true);
  try {
    await git(dir, ["push", "--quiet", "-u", "origin", "HEAD"], 120_000);
  } catch {
    await pullRebase(dir);
    await git(dir, ["push", "--quiet", "-u", "origin", "HEAD"], 120_000);
  }
  return { ...imported, sent: written.length, deletedShared: deleted.length };
}
