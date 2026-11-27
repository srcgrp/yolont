import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Where Ethos is installed. Read-only at runtime: only built-in defaults live here, never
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

/** User config (no secrets in files here except the credentials fallback). ETHOS_CONFIG_DIR overrides. */
export const CONFIG_DIR =
  env.ETHOS_CONFIG_DIR ?? (win ? join(env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "ethos") : join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ethos"));
/** Reviews DB + resume cache. ETHOS_DATA_DIR overrides. */
export const DATA_DIR =
  env.ETHOS_DATA_DIR ?? (win ? join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ethos") : join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "ethos"));

export const DB_PATH = join(DATA_DIR, "ethos.db");
export const SESSIONS_PATH = join(DATA_DIR, "sessions.json");

/** ~/.config/ethos/projects/<host>/<group>/<project> — `host` is a URL or bare host. */
export function userProjectDir(host: string, pathWithNamespace: string): string {
  // ':' (from a port) is illegal in Windows paths.
  return join(CONFIG_DIR, "projects", bareHost(host).replace(/:/g, "_"), ...pathWithNamespace.toLowerCase().split("/"));
}

/** "https://Git.Example.com:8443/gitlab" -> "git.example.com:8443"; a bare host passes through lowercased. */
export function bareHost(hostOrUrl: string): string {
  return (/^[a-z]+:\/\//i.test(hostOrUrl) ? new URL(hostOrUrl).host : hostOrUrl).toLowerCase();
}
