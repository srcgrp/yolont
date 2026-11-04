import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Anchored to the repo root via import.meta.url rather than cwd — this CLI is meant to
 * be runnable from anywhere, not just from inside a checkout of the scanned project. */
export const REPO_ROOT = join(__dirname, "..");
export const DEFAULT_RUBRIC_PATH = join(REPO_ROOT, ".pr-reviewer", "rubric.yml");
/** Per-project convention files live here (see local/conventions/resolve.ts); this is
 * the fallback used when a project has no file of its own. */
export const CONVENTIONS_DIR = join(REPO_ROOT, "conventions");
export const DEFAULT_CONVENTIONS_PATH = join(CONVENTIONS_DIR, "default.md");
/** Per-project performance zones, zones/<slug>.yaml — same slug as conventions (see PERF_ZONES.md). */
export const ZONES_DIR = join(REPO_ROOT, "zones");
