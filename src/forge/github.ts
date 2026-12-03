import type { DiscussionComment, FindingPosition, ForgeClient, ForgeProject, JobSummary, MrMetadata, PastMrNote, ProjectMrSummary, ProjectRef } from "./types.js";
import { PR_SCORE_LABEL, PR_SCORE_MARKER } from "./types.js";

/** Thrown for a non-2xx GitHub response; `status` lets callers treat 404 as "gone". */
export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface GhUser {
  login: string;
  id: number;
  type?: string;
}
interface GhComment {
  id: number;
  node_id: string;
  body: string;
  user: GhUser | null;
  author_association?: string;
  created_at: string;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  in_reply_to_id?: number;
}
interface GhPull {
  number: number;
  title: string;
  body: string | null;
  user: GhUser | null;
  draft?: boolean;
  labels: { name: string }[];
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
  html_url: string;
  merged_at: string | null;
}
interface GhRepo {
  id: number;
  full_name: string;
  name: string;
  html_url: string;
  default_branch: string;
}

/**
 * GitHub / GitHub Enterprise over plain fetch (REST + one GraphQL call for resolving threads,
 * which REST can't do). A GitLab "discussion" maps to a PR review-comment thread: discussionId
 * is the root review comment's id, replies hang off it.
 */
export class GitHubForge implements ForgeClient {
  readonly type = "github" as const;
  readonly host: string;
  private readonly api: string;
  private readonly graphqlUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly repoNames = new Map<number, string>();

  /** `host`: the web host ("github.com" or a GHE host). `fetch` is injectable for tests. */
  constructor(opts: { host?: string; token: string; fetch?: typeof fetch }) {
    this.host = (opts.host ?? "github.com").toLowerCase();
    const dotCom = this.host === "github.com";
    this.api = dotCom ? "https://api.github.com" : `https://${this.host}/api/v3`;
    this.graphqlUrl = dotCom ? "https://api.github.com/graphql" : `https://${this.host}/api/graphql`;
    this.token = opts.token;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  // ---- http ----

  private async request(method: string, pathOrUrl: string, body?: unknown, accept = "application/vnd.github+json"): Promise<Response> {
    const res = await this.fetchImpl(pathOrUrl.startsWith("http") ? pathOrUrl : `${this.api}${pathOrUrl}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: accept,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "yolont",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new GitHubError(`GitHub ${method} ${pathOrUrl} → ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`, res.status);
    }
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  /** Follows `Link: rel="next"` — the default page is 30, and marker lookups must see every comment. */
  private async paginate<T>(path: string, maxPages = Infinity): Promise<T[]> {
    const out: T[] = [];
    let url: string | undefined = `${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    for (let page = 0; url && page < maxPages; page++) {
      const res = await this.request("GET", url);
      const data = (await res.json()) as T[] | { jobs: T[] };
      out.push(...(Array.isArray(data) ? data : data.jobs));
      url = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    }
    return out;
  }

  /** "owner/repo" for API paths; a numeric id (what the DB stores) is resolved once and cached. */
  private async repo(project: ProjectRef): Promise<string> {
    if (typeof project === "string" && !/^\d+$/.test(project)) return project;
    const id = Number(project);
    let name = this.repoNames.get(id);
    if (!name) {
      name = (await this.json<GhRepo>("GET", `/repositories/${id}`)).full_name;
      this.repoNames.set(id, name);
    }
    return name;
  }

  private static comment(c: GhComment): DiscussionComment {
    const line = c.line ?? c.original_line ?? undefined;
    return { id: c.id, authorUsername: c.user?.login ?? "unknown", body: c.body ?? "", system: false, createdAt: c.created_at, file: c.path, line };
  }

  // ---- ForgeClient ----

  async getMergeRequest(project: ProjectRef, mrIid: number): Promise<MrMetadata> {
    const pr = await this.json<GhPull>("GET", `/repos/${await this.repo(project)}/pulls/${mrIid}`);
    return {
      projectId: project,
      iid: mrIid,
      title: pr.title ?? "",
      description: pr.body ?? "",
      authorUsername: pr.user?.login ?? "unknown",
      draft: Boolean(pr.draft),
      labels: pr.labels.map((l) => l.name),
      targetBranch: pr.base.ref,
      sourceBranch: pr.head.ref,
      sha: pr.head.sha,
      webUrl: pr.html_url,
      diffRefs: { baseSha: pr.base.sha, startSha: pr.base.sha, headSha: pr.head.sha },
    };
  }

  private async issueComments(project: ProjectRef, n: number): Promise<GhComment[]> {
    return this.paginate<GhComment>(`/repos/${await this.repo(project)}/issues/${n}/comments`);
  }

  /** Score comments carrying the marker, ignoring ones anybody could have pasted it into. */
  private async scoreComments(project: ProjectRef, n: number): Promise<GhComment[]> {
    return (await this.issueComments(project, n)).filter((c) => c.body?.includes(PR_SCORE_MARKER) && isTrustedCommenter(c));
  }

  async upsertPrScoreNote(project: ProjectRef, mrIid: number, body: string): Promise<void> {
    const repo = await this.repo(project);
    const existing = (await this.scoreComments(repo, mrIid))[0];
    if (existing) await this.json("PATCH", `/repos/${repo}/issues/comments/${existing.id}`, { body });
    else await this.json("POST", `/repos/${repo}/issues/${mrIid}/comments`, { body });
  }

  // Trusted commenters (bot, owner, member, collaborator) only. A collaborator could forge the
  // re-review state, but they can also edit the workflow on their own branch, so the gate never
  // held against them anyway.
  async getOwnPrScoreNote(project: ProjectRef, mrIid: number): Promise<string | null> {
    return (await this.scoreComments(project, mrIid))[0]?.body ?? null;
  }

  async removeLabel(project: ProjectRef, mrIid: number, label: string): Promise<void> {
    try {
      await this.request("DELETE", `/repos/${await this.repo(project)}/issues/${mrIid}/labels/${encodeURIComponent(label)}`);
    } catch (err) {
      console.warn(`[yolont] could not remove '${label}' label: ${(err as Error).message}`);
    }
  }

  async markReviewed(project: ProjectRef, mrIid: number): Promise<boolean> {
    try {
      await this.json("POST", `/repos/${await this.repo(project)}/issues/${mrIid}/labels`, { labels: [PR_SCORE_LABEL] });
      return true;
    } catch (err) {
      console.warn(`[yolont] could not add '${PR_SCORE_LABEL}' label: ${(err as Error).message}`);
      return false;
    }
  }

  async listPrScoreNotes(project: ProjectRef, mrIid: number): Promise<PastMrNote[]> {
    return (await this.scoreComments(project, mrIid)).map((c) => ({ mrIid, body: c.body, createdAt: c.created_at }));
  }

  async listAuthorMergeRequests(authorUsername: string, limit = 20, within?: ProjectRef): Promise<{ projectId: ProjectRef; iid: number }[]> {
    // Without `within` this searches every repo the token can see — fine for a user's PAT, but in
    // CI it should stay on the reviewed repo.
    const scope = within === undefined ? "" : ` repo:${await this.repo(within)}`;
    const q = encodeURIComponent(`type:pr author:${authorUsername} is:merged${scope}`);
    const res = await this.json<{ items: { number: number; repository_url: string }[] }>("GET", `/search/issues?q=${q}&sort=updated&order=desc&per_page=${Math.min(limit, 100)}`);
    return res.items.map((i) => ({ projectId: i.repository_url.replace(/^.*\/repos\//, ""), iid: i.number }));
  }

  /** `pipelineId` is an Actions workflow run id. Best-effort, like GitLab's. */
  async listPipelineJobs(project: ProjectRef, pipelineId: number): Promise<JobSummary[]> {
    try {
      const jobs = await this.paginate<{ name: string; status: string; conclusion: string | null }>(`/repos/${await this.repo(project)}/actions/runs/${pipelineId}/jobs`);
      return jobs.map((j) => ({ name: j.name, status: normalizeConclusion(j.status, j.conclusion), coverage: null }));
    } catch {
      return [];
    }
  }

  /** GitHub has no pipeline test-report API — the category is excluded, as for a GitLab pipeline without one. */
  async getTestReportSummary(): Promise<null> {
    return null;
  }

  async getMrDiffText(project: ProjectRef, mrIid: number): Promise<string> {
    return (await this.request("GET", `/repos/${await this.repo(project)}/pulls/${mrIid}`, undefined, "application/vnd.github.diff")).text();
  }

  async listProjectMergeRequests(project: ProjectRef, opts: { state?: "merged" | "opened" | "closed" | "all"; maxPages?: number } = {}): Promise<ProjectMrSummary[]> {
    const state = opts.state === "opened" ? "open" : opts.state === "merged" || opts.state === "closed" ? "closed" : "all";
    const pulls = await this.paginate<GhPull>(`/repos/${await this.repo(project)}/pulls?state=${state}&sort=updated&direction=desc`, opts.maxPages);
    return pulls
      .filter((p) => (opts.state === "merged" ? p.merged_at !== null : opts.state === "closed" ? p.merged_at === null : true))
      .map((p) => ({ iid: p.number, authorUsername: p.user?.login ?? "unknown", sha: p.head.sha, title: p.title ?? "", mergedAt: p.merged_at }));
  }

  async listMrDiscussions(project: ProjectRef, mrIid: number): Promise<DiscussionComment[]> {
    const repo = await this.repo(project);
    const [review, issue] = await Promise.all([this.paginate<GhComment>(`/repos/${repo}/pulls/${mrIid}/comments`), this.issueComments(repo, mrIid)]);
    return [...review, ...issue].map(GitHubForge.comment);
  }

  async postFindingDiscussion(project: ProjectRef, mrIid: number, body: string, position?: FindingPosition): Promise<{ discussionId: string; noteId: number }> {
    // GitHub issue comments aren't threads (no reply/resolve), so there's nothing honest to map a position-less finding to.
    if (!position) throw new Error("GitHub finding threads need a file/line position");
    const c = await this.json<GhComment>("POST", `/repos/${await this.repo(project)}/pulls/${mrIid}/comments`, {
      body,
      commit_id: position.headSha,
      path: position.filePath,
      line: position.line,
      side: "RIGHT",
    });
    return { discussionId: String(c.id), noteId: c.id };
  }

  async upsertDiscussionReply(project: ProjectRef, mrIid: number, discussionId: string, body: string, noteId?: number | null): Promise<number> {
    const repo = await this.repo(project);
    if (noteId != null) {
      try {
        await this.json("PATCH", `/repos/${repo}/pulls/comments/${noteId}`, { body });
        return noteId;
      } catch (err) {
        if ((err as GitHubError).status !== 404) throw err;
      }
    }
    return (await this.json<GhComment>("POST", `/repos/${repo}/pulls/${mrIid}/comments/${discussionId}/replies`, { body })).id;
  }

  async deleteDiscussionReply(project: ProjectRef, _mrIid: number, _discussionId: string, noteId: number): Promise<void> {
    try {
      await this.json("DELETE", `/repos/${await this.repo(project)}/pulls/comments/${noteId}`);
    } catch (err) {
      if ((err as GitHubError).status !== 404) throw err;
    }
  }

  /** REST can't resolve review threads; find the thread whose first comment is our root (by node id) and use GraphQL. */
  async resolveDiscussion(project: ProjectRef, mrIid: number, discussionId: string, resolved: boolean): Promise<void> {
    const repo = await this.repo(project);
    const root = await this.json<GhComment>("GET", `/repos/${repo}/pulls/comments/${discussionId}`);
    const [owner, name] = repo.split("/");
    let after: string | null = null;
    let threadId: string | undefined;
    do {
      type Page = { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: { id: string; comments: { nodes: { id: string }[] } }[] } } } };
      const data: Page = await this.graphql<Page>(
        `query($owner:String!,$name:String!,$n:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$n){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{id comments(first:1){nodes{id}}}}}}}`,
        { owner, name, n: mrIid, after },
      );
      const threads = data.repository.pullRequest.reviewThreads;
      threadId = threads.nodes.find((t) => t.comments.nodes[0]?.id === root.node_id)?.id;
      after = threads.pageInfo.hasNextPage ? threads.pageInfo.endCursor : null;
    } while (!threadId && after);
    if (!threadId) throw new Error(`No review thread found for comment ${discussionId}`);
    const mutation = resolved ? "resolveReviewThread" : "unresolveReviewThread";
    await this.graphql(`mutation($id:ID!){${mutation}(input:{threadId:$id}){thread{id}}}`, { id: threadId });
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.json<{ data?: T; errors?: { message: string }[] }>("POST", this.graphqlUrl, { query, variables });
    if (res.errors?.length) throw new Error(`GitHub GraphQL: ${res.errors.map((e) => e.message).join("; ")}`);
    return res.data as T;
  }

  /** Review comments grouped by thread root (GitHub's in_reply_to_id always points at the root). */
  async listMrDiscussionThreads(project: ProjectRef, mrIid: number): Promise<{ discussionId: string; notes: DiscussionComment[] }[]> {
    const comments = await this.paginate<GhComment>(`/repos/${await this.repo(project)}/pulls/${mrIid}/comments`);
    const threads = new Map<string, DiscussionComment[]>();
    for (const c of comments) {
      const root = String(c.in_reply_to_id ?? c.id);
      threads.set(root, [...(threads.get(root) ?? []), GitHubForge.comment(c)]);
    }
    return [...threads].map(([discussionId, notes]) => ({ discussionId, notes }));
  }

  async getCurrentUser(): Promise<{ username: string; id: number }> {
    const u = await this.json<GhUser>("GET", "/user");
    return { username: u.login, id: u.id };
  }

  async getProject(project: ProjectRef): Promise<ForgeProject> {
    const r = await this.json<GhRepo>("GET", typeof project === "number" || /^\d+$/.test(project) ? `/repositories/${project}` : `/repos/${project}`);
    this.repoNames.set(r.id, r.full_name);
    return { id: r.id, pathWithNamespace: r.full_name, name: r.name, webUrl: r.html_url, defaultBranch: r.default_branch };
  }

  async listFiles(project: ProjectRef, ref: string): Promise<string[]> {
    // `truncated: true` past ~100k entries — a partial list is fine for sampling.
    const t = await this.json<{ tree: { path: string; type: string }[] }>("GET", `/repos/${await this.repo(project)}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    return t.tree.filter((e) => e.type === "blob").map((e) => e.path);
  }

  async readFile(project: ProjectRef, path: string, ref: string): Promise<string | null> {
    const p = path.split("/").map(encodeURIComponent).join("/");
    try {
      const res = await this.request("GET", `/repos/${await this.repo(project)}/contents/${p}?ref=${encodeURIComponent(ref)}`, undefined, "application/vnd.github.raw");
      return await res.text();
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return null;
      throw err;
    }
  }


  async openOrUpdateChangeRequest(project: ProjectRef, opts: { sourceBranch: string; targetBranch: string; title: string; description: string }): Promise<{ url: string; created: boolean }> {
    const repo = await this.repo(project);
    const owner = repo.split("/")[0]!;
    const open = await this.json<{ number: number; html_url: string }[]>("GET", `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${opts.sourceBranch}`)}&base=${encodeURIComponent(opts.targetBranch)}`);
    if (open[0]) {
      await this.json("PATCH", `/repos/${repo}/pulls/${open[0].number}`, { body: opts.description });
      return { url: open[0].html_url, created: false };
    }
    const pr = await this.json<{ html_url: string }>("POST", `/repos/${repo}/pulls`, { title: opts.title, head: opts.sourceBranch, base: opts.targetBranch, body: opts.description });
    return { url: pr.html_url, created: true };
  }
}

/** Check-run conclusion → the "success"/"failed" vocabulary scoreFromJob understands. */
export function normalizeConclusion(status: string, conclusion: string | null): string {
  if (conclusion === "success") return "success";
  if (conclusion === "failure" || conclusion === "timed_out") return "failed";
  return conclusion ?? status;
}

/** On a public repo anyone can comment, so a marker comment only counts from a bot (the Actions
 * token posts as github-actions[bot]) or someone with a role on the repo. */
function isTrustedCommenter(c: GhComment): boolean {
  return c.user?.type === "Bot" || ["OWNER", "MEMBER", "COLLABORATOR"].includes(c.author_association ?? "");
}
