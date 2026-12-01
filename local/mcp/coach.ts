import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { CHANGE_TYPE_CHECKS, CHANGE_TYPE_LABELS, hintFromMr, type ChangeTypeGuess } from "../../src/changeType.js";
import { computeDiffStats } from "../../src/checks/diffSize.js";
import { scanDiffForSecrets } from "../../src/checks/secrets.js";
import { parseGitAddress } from "../../src/forge/index.js";
import { listDiffFiles, omitGeneratedFiles } from "../../src/git.js";
import { loadRubric } from "../../src/rubric/loader.js";
import type { ZoneHit } from "../../src/zones/zones.js";
import { forgeUrl, loadConfig } from "../config/config.js";
import { resolveProjectFiles, type ProjectFiles } from "../conventions/resolve.js";
import { openDb } from "../db/client.js";
import { forgeFor, forgeToken } from "../forge.js";
import { buildAuthorHistorySummary, zoneReportFor } from "../memory/context.js";
import { bareHost, DEFAULT_CONVENTIONS_PATH } from "../paths.js";

/**
 * The MCP "coach": read-only guidance for a coding agent, before and after it writes code.
 * No LLM call, no score, nothing stored or posted. Everything here returns text; nothing
 * prints (the MCP server's stdout is the protocol).
 */

const CONVENTIONS_CAP = 30_000;

interface Repo {
  cwd: string;
  host: string;
  projectPath: string;
  files: ProjectFiles;
}

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 50 * 1024 * 1024 }).trimEnd();

function repoAt(cwd: string): Repo {
  let origin: string;
  try {
    origin = git(cwd, ["remote", "get-url", "origin"]);
  } catch {
    throw new Error(`${cwd} isn't a git checkout with an 'origin' remote. Run the agent inside your project, or pass repo.`);
  }
  const bases = loadConfig().forges.filter((f) => f.type === "gitlab" && f.url).map(forgeUrl);
  const address = parseGitAddress(origin, bases);
  if (!address) throw new Error("Couldn't read the project from the 'origin' remote.");
  return { cwd, host: address.host, projectPath: address.projectPath, files: resolveProjectFiles(address.host, address.projectPath, cwd) };
}

const usernames = new Map<string, Promise<string | undefined>>();

/**
 * Your forge username, from the token you saved for this host (never guessed from git config).
 * Only for hosts set up in the wizard; undefined when offline (e.g. VPN off) or not set up.
 */
function myUsername(host: string): Promise<string | undefined> {
  if (!usernames.has(host)) {
    const lookup = async () => {
      if (!loadConfig().forges.some((f) => f.host === host)) return undefined;
      const timeout = new Promise<undefined>((r) => setTimeout(() => r(undefined), 15_000).unref());
      return Promise.race([forgeFor(host).getCurrentUser().then((u) => u.username), timeout]);
    };
    usernames.set(host, lookup().catch(() => undefined));
  }
  return usernames.get(host)!.then((u) => {
    if (!u) usernames.delete(host); // try again next call (VPN may be on by then)
    return u;
  });
}

function projectDbId(db: ReturnType<typeof openDb>, host: string, path: string): number | undefined {
  const row = db.prepare("SELECT id FROM projects WHERE forge_host = ? AND path_with_namespace = ?").get(bareHost(host), path) as { id: number } | undefined;
  return row?.id;
}

function conventionsSection(repo: Repo): string {
  const path = repo.files.conventions ?? DEFAULT_CONVENTIONS_PATH;
  let text = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
  if (!text) return "## Team conventions\n\nNone set up for this project yet (run `yolont` → Conventions).";
  const cut = text.length > CONVENTIONS_CAP;
  if (cut) text = text.slice(0, CONVENTIONS_CAP);
  const from = repo.files.conventions ? "" : " (Yolont's built-in defaults: this project has none of its own yet)";
  return `## Team conventions${from}\n\n${text}${cut ? "\n\n…(cut: the conventions file is longer)" : ""}`;
}

function zonesSection(hits: ZoneHit[], title: string): string {
  if (hits.length === 0) return "";
  const lines = hits.map((h) => {
    const z = h.zone;
    return [
      `- **[${z.level}] ${z.id}**${z.why ? `: ${z.why}` : ""}`,
      h.files.length ? `  files: ${h.files.join(", ")}` : `  paths: ${z.paths.join(", ")}`,
      ...(z.watch_for.length ? [`  watch for: ${z.watch_for.join("; ")}`] : []),
      ...(h.feedback?.length ? [`  past reviewer feedback: ${h.feedback.join("; ")}`] : []),
    ].join("\n");
  });
  return `## ${title}\n\nRed zones run on every request or can't be undone: be extra careful there.\n\n${lines.join("\n")}`;
}

function whyNoUsername(host: string): string {
  const saved = loadConfig().forges.find((f) => f.host === host);
  if (!saved) return `${host} isn't set up in Yolont (run \`yolont\` once in this repo)`;
  if (!forgeToken(host, saved.type)) return `the ${host} token couldn't be read (the agent may start MCP servers without access to your OS keychain; YOLONT_NO_KEYCHAIN=1 with a credentials file avoids that)`;
  return `${host} isn't reachable right now (VPN?)`;
}

async function memorySection(db: ReturnType<typeof openDb>, repo: Repo, dbProjectId: number | undefined): Promise<string> {
  const me = await myUsername(repo.host);
  if (!me) return `## Your past review lessons\n\nNot available: ${whyNoUsername(repo.host)}.`;
  if (dbProjectId === undefined) return `## Your past review lessons\n\nNo reviews of ${repo.projectPath} in Yolont yet.`;
  const summary = buildAuthorHistorySummary(db, { host: repo.host, username: me }, dbProjectId);
  return `## Your past review lessons (${me})\n\nFrom earlier reviews of your PRs: avoid repeating these.\n\n${summary}`;
}

/** `yolont_guidelines`: what the team expects, before or while writing. */
export async function guidelines(cwd: string, files?: string[]): Promise<string> {
  const repo = repoAt(cwd);
  const db = openDb();
  try {
    const dbProjectId = projectDbId(db, repo.host, repo.projectPath);
    let zones = "";
    if (files?.length) {
      zones = zonesSection(zoneReportFor(db, dbProjectId, repo.files, files)?.hits ?? [], "Zones these files are in");
    } else {
      const all = zoneReportFor(db, dbProjectId, repo.files, [])?.zones ?? [];
      zones = zonesSection(all.map((zone) => ({ zone, files: [] }) as ZoneHit), "The project's zones");
    }
    return [`# Yolont guidelines: ${repo.host}/${repo.projectPath}`, conventionsSection(repo), zones, await memorySection(db, repo, dbProjectId)].filter(Boolean).join("\n\n");
  } finally {
    db.close();
  }
}

/** Branch names and refs only: a value starting with "-" would be read by git as an option. */
const SAFE_REF = /^[A-Za-z0-9._\/][A-Za-z0-9._\/-]*$/;

function resolveBase(cwd: string, base?: string): string {
  if (base) {
    if (!SAFE_REF.test(base)) throw new Error(`Not a branch name: ${base}`);
    return base;
  }
  try {
    return git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]); // e.g. origin/main
  } catch {
    for (const ref of ["origin/main", "origin/master", "main", "master"]) {
      try {
        git(cwd, ["rev-parse", "--verify", "--quiet", ref]);
        return ref;
      } catch {
        // next
      }
    }
  }
  throw new Error("Couldn't find the base branch. Pass base (e.g. origin/main).");
}

function changeTypeOf(branch: string, subjects: string[]): ChangeTypeGuess | null {
  for (const title of subjects) {
    const hint = hintFromMr({ title, sourceBranch: branch });
    if (hint) return hint;
  }
  return hintFromMr({ title: "", sourceBranch: branch });
}

/** `yolont_check_my_changes`: a checklist for the local branch (committed + staged + unstaged). */
export async function checkMyChanges(cwd: string, opts: { base?: string; fetch?: boolean } = {}): Promise<string> {
  const repo = repoAt(cwd);
  const base = resolveBase(cwd, opts.base);
  if (opts.fetch && base.startsWith("origin/")) git(cwd, ["fetch", "--quiet", "origin", base.slice("origin/".length)]);
  const mergeBase = git(cwd, ["merge-base", base, "HEAD"]);
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const { text, omittedFiles } = omitGeneratedFiles(git(cwd, ["diff", mergeBase]));
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
  const files = listDiffFiles(text);
  const diffCmd = `git diff ${mergeBase.slice(0, 12)}`;

  const head = `# Yolont pre-PR checklist: ${branch} vs ${base}`;
  if (files.length === 0) {
    return `${head}\n\nNo changes against ${base} yet${untracked.length ? ` (untracked files aren't checked until you \`git add\` them: ${untracked.join(", ")})` : ""}.`;
  }

  const stats = computeDiffStats(text);
  const maxLines = loadRubric(repo.files.rubric).max_lines;
  const total = stats.added + stats.deleted;
  const subjects = git(cwd, ["log", "--format=%s", `${mergeBase}..HEAD`]).split("\n").filter(Boolean);
  const type = changeTypeOf(branch, subjects);
  const secrets = await scanDiffForSecrets(text);

  const db = openDb();
  try {
    const dbProjectId = projectDbId(db, repo.host, repo.projectPath);
    const report = zoneReportFor(db, dbProjectId, repo.files, files);
    const sections = [
      head,
      `Your changes: \`${diffCmd}\` — ${files.length} file(s), +${stats.added}/-${stats.deleted}.` +
        (omittedFiles.length ? ` Generated files skipped: ${omittedFiles.join(", ")}.` : "") +
        (untracked.length ? ` Untracked (not checked; \`git add\` them to include): ${untracked.join(", ")}.` : ""),
      secrets.scannerFailed
        ? `## Secrets: ⚠ the scan didn't run\n\n${secrets.scannerError}. Install gitleaks (or run \`yolont\`, which offers to); the PR review won't send an unscanned diff to an LLM.`
        : secrets.findings.length
          ? `## Secrets: ✗ ${secrets.findings.length} possible secret(s)\n\nRemove these before pushing (a real key must also be rotated). Not a secret? Add a \`gitleaks:allow\` comment on the line.\n\n${secrets.findings.map((f) => `- ${f.file}:${f.line} ${f.ruleId}`).join("\n")}`
          : "## Secrets: ✓ none found",
      total > maxLines
        ? `## Size: ✗ ${total} changed lines, over the team's ${maxLines}-line guideline\n\nBig PRs score lower and get worse reviews. Can it be split?`
        : `## Size: ✓ ${total} changed lines (guideline: ${maxLines})`,
      type
        ? `## Change type: ${CHANGE_TYPE_LABELS[type.type]} (${type.reason})\n\n${CHANGE_TYPE_CHECKS[type.type]}`
        : "## Change type: unknown\n\nName the branch or commit like `fix/…`, `feat: …`, `refactor: …` so the review applies the right checks.",
      zonesSection(report?.hits ?? [], "Zones you touched"),
      conventionsSection(repo),
      await memorySection(db, repo, dbProjectId),
      `## How to use this\n\nRead \`${diffCmd}\` and check it against every section above: each convention, each zone's "watch for", the change type's checks, and your past lessons. Fix what fails, then call yolont_check_my_changes again. Nothing here is a score: the real review happens on the PR.`,
    ];
    return sections.filter(Boolean).join("\n\n");
  } finally {
    db.close();
  }
}
