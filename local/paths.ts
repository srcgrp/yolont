import { existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Where Yolont is installed. Read-only at runtime: only built-in defaults live here, never
 * user state — an npm install may not be writable, and an upgrade replaces it. */
export const INSTALL_ROOT = join(__dirname, "..");
export const DEFAULT_RUBRIC_PATH = join(INSTALL_ROOT, ".pr-reviewer", "rubric.yml");
/** Built-in convention files, offered as starting points when a project has none. */
export const BUILTIN_CONVENTIONS_DIR = join(INSTALL_ROOT, "conventions");
export const DEFAULT_CONVENTIONS_PATH = join(BUILTIN_CONVENTIONS_DIR, "default.md");
/** Built-in zone templates per stack (react-spa, nextjs, node-api, generic). */
export const ZONE_TEMPLATES_DIR = join(INSTALL_ROOT, "templates", "zones");

const env = process.env;
const win = process.platform === "win32";

// ---- renamed from Ethos (2026-11-29): old names keep working ----
// ETHOS_* env vars count as YOLONT_* when those aren't set.
for (const [k, v] of Object.entries(env)) if (k.startsWith("ETHOS_") && env[`YOLONT_${k.slice(6)}`] === undefined) env[`YOLONT_${k.slice(6)}`] = v;

/**
 * The default folder, taking over the old Ethos one once: a rename (same disk, atomic), so the
 * reviews DB, memory repo clones and credentials file move together. If the move fails (another
 * disk, permissions) the old folder keeps being used, so nothing is ever left behind.
 */
function adopt(base: string): string {
  const dir = join(base, "yolont");
  const old = join(base, "ethos");
  if (existsSync(dir) || !existsSync(old)) return dir;
  try {
    renameSync(old, dir);
    return dir;
  } catch {
    return old;
  }
}

/** User config (no secrets in files here except the credentials fallback). YOLONT_CONFIG_DIR overrides. */
export const CONFIG_DIR = env.YOLONT_CONFIG_DIR ?? adopt(win ? (env.APPDATA ?? join(homedir(), "AppData", "Roaming")) : env.XDG_CONFIG_HOME || join(homedir(), ".config"));
/** Reviews DB + resume cache. YOLONT_DATA_DIR overrides. */
export const DATA_DIR = env.YOLONT_DATA_DIR ?? adopt(win ? (env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local")) : env.XDG_DATA_HOME || join(homedir(), ".local", "share"));

export const DB_PATH = join(DATA_DIR, "yolont.db");
// The DB file inside a taken-over folder (plus SQLite's -wal/-shm side files, so nothing is lost).
if (!existsSync(DB_PATH) && existsSync(join(DATA_DIR, "ethos.db"))) {
  for (const ext of ["", "-wal", "-shm"]) {
    const from = join(DATA_DIR, `ethos.db${ext}`);
    if (existsSync(from)) renameSync(from, `${DB_PATH}${ext}`);
  }
}
export const SESSIONS_PATH = join(DATA_DIR, "sessions.json");

/** ~/.config/yolont/projects/<host>/<group>/<project> — `host` is a URL or bare host. */
export function userProjectDir(host: string, pathWithNamespace: string): string {
  // ':' (from a port) is illegal in Windows paths.
  return join(CONFIG_DIR, "projects", bareHost(host).replace(/:/g, "_"), ...pathWithNamespace.toLowerCase().split("/"));
}

/** "https://Git.Example.com:8443/gitlab" -> "git.example.com:8443"; a bare host passes through lowercased. */
export function bareHost(hostOrUrl: string): string {
  return (/^[a-z]+:\/\//i.test(hostOrUrl) ? new URL(hostOrUrl).host : hostOrUrl).toLowerCase();
}
