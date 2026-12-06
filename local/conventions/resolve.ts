import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BUILTIN_CONVENTIONS_DIR, DEFAULT_CONVENTIONS_PATH, DEFAULT_RUBRIC_PATH, userProjectDir } from "../paths.js";
import { projectSettingsDir } from "../sync/source.js";

/** Built-in convention files to pick from when a project has none of its own. */
export function listConventionFiles(): string[] {
  return readdirSync(BUILTIN_CONVENTIONS_DIR)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => join(BUILTIN_CONVENTIONS_DIR, f));
}

/** "group/app" -> "group-app" — the pre-Yolont flat file naming (legacy migration only). */
export function slugifyProjectPath(pathWithNamespace: string): string {
  return pathWithNamespace
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

/** git@host:g/p.git | https://host/g/p(.git) -> "g/p" (lowercase), or null. */
export function remoteProjectPath(remoteUrl: string): string | null {
  const m = remoteUrl.trim().match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?[^/:]+(?::\d+)?[:/](.+?)(?:\.git)?\/?$/i);
  return m ? m[1]!.toLowerCase() : null;
}

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/** `<checkout>/.yolont` when cwd is a checkout of this very project (origin matches), else null.
 * The match check matters: reviewing project A from inside a checkout of B must not use B's config. */
export function repoYolontDir(pathWithNamespace: string, cwd = process.cwd()): string | null {
  const top = git(["-C", cwd, "rev-parse", "--show-toplevel"]);
  const origin = top && git(["-C", top, "remote", "get-url", "origin"]);
  if (!top || !origin || remoteProjectPath(origin) !== pathWithNamespace.toLowerCase()) return null;
  // .ethos/ = the folder's name before the rename; still read.
  return [join(top, ".yolont"), join(top, ".ethos")].find((d) => existsSync(d)) ?? null;
}

/** cwd is a checkout of this project (origin matches) with `sha` checked out at HEAD. */
export function isCheckoutOf(pathWithNamespace: string, sha: string, cwd = process.cwd()): boolean {
  const origin = git(["-C", cwd, "remote", "get-url", "origin"]);
  return !!origin && remoteProjectPath(origin) === pathWithNamespace.toLowerCase() && git(["-C", cwd, "rev-parse", "HEAD"]) === sha;
}

export interface ProjectFiles {
  /** Where this project's files are written (user config dir). */
  dir: string;
  conventions: string | null;
  zones: string | null;
  zonesGraph: string | null;
  /** Risk tiers; null = off. */
  policy: string | null;
  rubric: string;
}

/**
 * Per-project config, first hit wins: the project's own committed `.yolont/` (team-reviewed,
 * also what CI reads) > its team data repo when the project is shared there, else
 * the user's ~/.config/yolont/projects/<host>/<path>/ > built-in rubric.
 * The rubric (weights, threshold) is personal: your own file beats the team data repo's.
 * conventions/zones are null when nothing exists — callers decide the fallback.
 */
export function resolveProjectFiles(host: string, pathWithNamespace: string, cwd?: string): ProjectFiles {
  const dir = projectSettingsDir(host, pathWithNamespace);
  const dirs = [repoYolontDir(pathWithNamespace, cwd), dir].filter((d): d is string => !!d);
  const find = (name: string) => dirs.map((d) => join(d, name)).find((p) => existsSync(p)) ?? null;
  return {
    dir,
    conventions: find("conventions.md"),
    zones: find("zones.yaml"),
    zonesGraph: find("zones.graph.json"),
    policy: find("policy.yml"),
    rubric: [repoYolontDir(pathWithNamespace, cwd), userProjectDir(host, pathWithNamespace), dir].filter((d): d is string => !!d).map((d) => join(d, "rubric.yml")).find((p) => existsSync(p)) ?? DEFAULT_RUBRIC_PATH,
  };
}

export { DEFAULT_CONVENTIONS_PATH };
