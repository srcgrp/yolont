import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CONVENTIONS_DIR, DEFAULT_CONVENTIONS_PATH, ZONES_DIR } from "../paths.js";

/** All convention .md files available to pick from, for the TUI selection fallback. */
export function listConventionFiles(): string[] {
  return readdirSync(CONVENTIONS_DIR)
    .filter((f) => f.endsWith(".md"))
    .sort();
}

/** "frontend/app" -> "frontend-app", matching a file in conventions/. */
export function slugifyProjectPath(pathWithNamespace: string): string {
  return pathWithNamespace
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

/**
 * Each GitLab project can have its own conventions/<slug>.md here (this repo has no
 * checkout of the target project, so there's nowhere else for a per-repo file to live).
 * Falls back to conventions/default.md when the project has no file of its own yet.
 */
export function resolveConventionsPath(pathWithNamespace: string | null | undefined): string {
  if (pathWithNamespace) {
    const candidate = join(CONVENTIONS_DIR, `${slugifyProjectPath(pathWithNamespace)}.md`);
    if (existsSync(candidate)) return candidate;
  }
  return DEFAULT_CONVENTIONS_PATH;
}

/** zones/<slug>.yaml for this project; no default — a project without one just has no zones. */
export function zonesPathFor(pathWithNamespace: string): string {
  return join(ZONES_DIR, `${slugifyProjectPath(pathWithNamespace)}.yaml`);
}

/** zones/<slug>.graph.json — import reachability written by `cli.ts zones graph`; optional. */
export function zonesGraphPathFor(pathWithNamespace: string): string {
  return join(ZONES_DIR, `${slugifyProjectPath(pathWithNamespace)}.graph.json`);
}
