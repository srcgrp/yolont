import { GitHubForge } from "./github.js";
import { GitLabForge } from "./gitlab.js";
import type { ForgeClient, ForgeType } from "./types.js";

export * from "./types.js";
export { GitHubForge, GitLabForge };

export interface ChangeRef {
  type: ForgeType;
  /** Bare web host, lowercased, with port: the identity key. */
  host: string;
  /** "group/sub/project" | "owner/repo", as written in the URL. */
  projectPath: string;
  number: number;
}

/**
 * Parses an MR/PR web URL. The URL shape alone tells the forge apart (`/-/merge_requests/N`
 * vs `/pull/N`), so no network probe is needed. `gitlabBaseUrls` are configured instance URLs:
 * a GitLab served under a sub-path ("https://host/gitlab") has that prefix stripped.
 */
export function parseChangeUrl(input: string, gitlabBaseUrls: string[] = []): ChangeRef | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  const host = url.host.toLowerCase();
  const path = url.pathname.replace(/\/+$/, "");

  const gh = path.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/);
  if (gh) return { type: "github", host, projectPath: `${gh[1]}/${gh[2]}`, number: Number(gh[3]) };

  const gl = path.match(/^(.+?)\/-\/merge_requests\/(\d+)(?:\/|$)/);
  if (!gl) return null;
  let projectPath = gl[1]!;
  const base = gitlabBaseUrls.map((b) => new URL(b)).find((b) => b.host.toLowerCase() === host && b.pathname !== "/" && projectPath.startsWith(`${b.pathname.replace(/\/$/, "")}/`));
  if (base) projectPath = projectPath.slice(base.pathname.replace(/\/$/, "").length);
  return { type: "gitlab", host, projectPath: decodeURIComponent(projectPath.replace(/^\//, "")), number: Number(gl[2]) };
}

/** `url` is the GitLab instance URL (may carry a sub-path); ignored for GitHub, which derives its API from `host`. */
export function createForge(opts: { type: ForgeType; host: string; url?: string; token: string }): ForgeClient {
  return opts.type === "github" ? new GitHubForge({ host: opts.host, token: opts.token }) : new GitLabForge({ url: opts.url ?? `https://${opts.host}`, token: opts.token });
}

export interface GitAddress {
  /** Bare web host. For ssh remotes the ssh port is dropped — it isn't the web port. */
  host: string;
  projectPath: string;
  /** Set when the address was an MR/PR URL. */
  ref?: ChangeRef;
}

/**
 * Anything a user might paste or `git remote` prints: an MR/PR URL, `https://host/g/p(.git)`,
 * `git@host:g/p.git`, `ssh://git@host:2222/g/p.git`. Paths keep their case (GitHub API is
 * case-insensitive, GitLab paths are lowercase anyway).
 */
export function parseGitAddress(input: string, gitlabBaseUrls: string[] = []): GitAddress | null {
  const s = input.trim();
  const ref = parseChangeUrl(s, gitlabBaseUrls);
  if (ref) return { host: ref.host, projectPath: ref.projectPath, ref };
  // scp-like ssh: git@host:group/project.git (no scheme)
  const scp = !s.includes("://") && s.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+?)(?:\.git)?\/?$/);
  if (scp) return { host: scp[1]!.toLowerCase(), projectPath: scp[2]! };
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "").replace(/\/-\/.*$/, "");
  if (!path.includes("/")) return null;
  const host = (url.protocol.startsWith("ssh") || url.protocol === "git:" ? url.hostname : url.host).toLowerCase();
  let projectPath = path;
  const base = gitlabBaseUrls.map((b) => new URL(b)).find((b) => b.host.toLowerCase() === host && b.pathname !== "/" && `/${path}`.startsWith(`${b.pathname.replace(/\/$/, "")}/`));
  if (base) projectPath = path.slice(base.pathname.replace(/^\/|\/$/g, "").length + 1);
  return { host, projectPath: decodeURIComponent(projectPath) };
}

/**
 * Which forge runs on `host`? github.com is known; otherwise GitLab answers /api/v4/version
 * (401 without a token still counts — it's GitLab saying no), and GitHub Enterprise answers
 * /api/v3/meta without auth. null = couldn't tell (offline, VPN, something else): ask the user.
 */
export async function probeForgeType(host: string, fetchImpl: typeof fetch = fetch): Promise<ForgeType | null> {
  if (host === "github.com") return "github";
  const get = (path: string) => fetchImpl(`https://${host}${path}`, { signal: AbortSignal.timeout(8000), redirect: "manual" }).catch(() => null);
  const gl = await get("/api/v4/version");
  if (gl && (gl.status === 200 || gl.status === 401) && gl.headers.get("content-type")?.includes("json")) return "gitlab";
  const gh = await get("/api/v3/meta");
  if (gh?.ok && gh.headers.get("content-type")?.includes("json")) return "github";
  return null;
}
