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
