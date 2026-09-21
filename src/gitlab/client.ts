import { Gitlab } from "@gitbeaker/rest";

export const PR_SCORE_MARKER = "<!-- pr-score:v1 -->";

export interface MrMetadata {
  projectId: number;
  iid: number;
  title: string;
  description: string;
  authorUsername: string;
  draft: boolean;
  labels: string[];
  targetBranch: string;
  sourceBranch: string;
  sha: string;
  webUrl: string;
}

export interface JobSummary {
  name: string;
  status: string;
  coverage: number | null;
}

export interface PastMrNote {
  mrIid: number;
  body: string;
  createdAt: string;
}

export interface ProjectMrSummary {
  iid: number;
  authorUsername: string;
  sha: string;
  title: string;
  mergedAt: string | null;
}

export interface DiscussionComment {
  id: number;
  authorUsername: string;
  body: string;
  system: boolean;
  createdAt: string;
  file?: string;
  line?: number;
}

interface DiscussionNotePosition {
  new_path?: string;
  old_path?: string;
  new_line?: string;
  old_line?: string;
}

export class GitlabClient {
  private api: Gitlab;

  constructor(opts: { host: string; token: string }) {
    this.api = new Gitlab({ host: opts.host, token: opts.token });
  }

  async getMergeRequest(projectId: number, mrIid: number): Promise<MrMetadata> {
    const mr = await this.api.MergeRequests.show(projectId, mrIid);
    return {
      projectId,
      iid: mrIid,
      title: mr.title ?? "",
      description: mr.description ?? "",
      authorUsername: mr.author?.username ?? "unknown",
      draft: Boolean(mr.draft || mr.work_in_progress),
      labels: Array.isArray(mr.labels) ? mr.labels.map((l) => (typeof l === "string" ? l : l.name)) : [],
      targetBranch: mr.target_branch ?? "main",
      sourceBranch: mr.source_branch ?? "",
      sha: mr.sha ?? "",
      webUrl: mr.web_url ?? "",
    };
  }

  async upsertPrScoreNote(projectId: number, mrIid: number, body: string): Promise<void> {
    const notes = await this.api.MergeRequestNotes.all(projectId, mrIid);
    const existing = notes.find((n) => typeof n.body === "string" && n.body.includes(PR_SCORE_MARKER));
    if (existing) {
      await this.api.MergeRequestNotes.edit(projectId, mrIid, existing.id, { body });
    } else {
      await this.api.MergeRequestNotes.create(projectId, mrIid, body);
    }
  }

  /** All notes on an MR that carry our marker, oldest first — used for history rebuild. */
  async listPrScoreNotes(projectId: number, mrIid: number): Promise<PastMrNote[]> {
    const notes = await this.api.MergeRequestNotes.all(projectId, mrIid);
    return notes
      .filter((n) => typeof n.body === "string" && n.body.includes(PR_SCORE_MARKER))
      .map((n) => ({ mrIid, body: n.body as string, createdAt: (n.created_at as string) ?? "" }));
  }

  /** Past MRs by this author across all projects the token can see, newest first. */
  async listAuthorMergeRequests(authorUsername: string, limit = 20): Promise<{ projectId: number; iid: number }[]> {
    const mrs = await this.api.MergeRequests.all({
      authorUsername,
      scope: "all",
      state: "merged",
      orderBy: "updated_at",
      sort: "desc",
      perPage: limit,
    });
    return mrs.map((mr) => ({ projectId: mr.project_id as number, iid: mr.iid as number }));
  }

  /** Best-effort like getTestReportSummary: a bad/inaccessible pipeline ID degrades to "no
   * job data" (job:<name> categories excluded, per pipelineResults.ts), not a crash. */
  async listPipelineJobs(projectId: number, pipelineId: number): Promise<JobSummary[]> {
    try {
      const jobs = await this.api.Jobs.all(projectId, { pipelineId });
      return jobs.map((j) => ({
        name: j.name,
        status: j.status,
        coverage: j.coverage != null ? Number(j.coverage) : null,
      }));
    } catch {
      return [];
    }
  }

  /**
   * Fetches the MR diff via the GitLab API instead of local `git` — the fallback used
   * when there's no local checkout of the target repo at all (ad-hoc/local testing
   * against a project you haven't cloned, or scoring across repos generically). Not the
   * default in a real CI job: this endpoint truncates large diffs per-file independent
   * of our own `max_diff_bytes`, whereas a local `git diff` is complete.
   *
   * GitLab's diff entries omit the `--- a/...`/`+++ b/...` header lines (implied by
   * old_path/new_path), so they're reconstructed here into a standard unified diff —
   * good enough for the diff-size count, gitleaks, and the LLM prompt, none of which
   * need real git plumbing, just the patch text.
   */
  async getMrDiffText(projectId: number, mrIid: number): Promise<string> {
    const diffs = await this.api.MergeRequests.allDiffs(projectId, mrIid);
    return diffs
      .map((d) => {
        const header = `diff --git a/${d.old_path} b/${d.new_path}\n--- a/${d.old_path}\n+++ b/${d.new_path}\n`;
        return header + d.diff;
      })
      .join("\n");
  }

  /** All MRs in a project (not scoped to one author) — used by the local backfill/mining tool. */
  async listProjectMergeRequests(
    projectId: number,
    opts: { state?: "merged" | "opened" | "closed" | "all"; maxPages?: number } = {},
  ): Promise<ProjectMrSummary[]> {
    const mrs = await this.api.MergeRequests.all({
      projectId,
      state: opts.state === "all" ? undefined : opts.state,
      orderBy: "updated_at",
      sort: "desc",
      perPage: 100,
      maxPages: opts.maxPages,
    });
    return mrs.map((mr) => ({
      iid: mr.iid,
      authorUsername: mr.author?.username ?? "unknown",
      sha: mr.sha ?? "",
      title: mr.title ?? "",
      mergedAt: mr.merged_at,
    }));
  }

  /**
   * Real human review comments on an MR (diff-line and general discussion notes),
   * filtered to non-system notes only — used by the local mining tool to build the
   * `human_review_comments` table. Caller is responsible for excluding the pr-score
   * bot's own notes (see getCurrentUser) since a bot's PR-Score comment is itself a
   * non-system note and would otherwise be mined as "human" signal.
   */
  async listMrDiscussions(projectId: number, mrIid: number): Promise<DiscussionComment[]> {
    const discussions = await this.api.MergeRequestDiscussions.all(projectId, mrIid);
    const comments: DiscussionComment[] = [];
    for (const discussion of discussions) {
      for (const note of discussion.notes ?? []) {
        if (note.system) continue;
        const position = (note as { position?: DiscussionNotePosition }).position;
        comments.push({
          id: note.id,
          authorUsername: note.author?.username ?? "unknown",
          body: note.body ?? "",
          system: false,
          createdAt: note.created_at ?? "",
          file: position?.new_path ?? position?.old_path,
          line: position?.new_line ? Number(position.new_line) : position?.old_line ? Number(position.old_line) : undefined,
        });
      }
    }
    return comments;
  }

  /** Used once at the start of a mining run to identify (and exclude) the bot's own notes. */
  async getCurrentUser(): Promise<{ username: string; id: number }> {
    const user = await this.api.Users.showCurrentUser();
    return { username: user.username, id: user.id };
  }

  async getProject(projectId: number): Promise<{ id: number; pathWithNamespace: string; name: string }> {
    const project = await this.api.Projects.show(projectId);
    return { id: project.id, pathWithNamespace: project.path_with_namespace, name: project.name };
  }

  /** Best-effort: returns null if the pipeline has no test report (not all repos publish one). */
  async getTestReportSummary(projectId: number, pipelineId: number): Promise<{ total: number; success: number } | null> {
    try {
      const report = await this.api.Pipelines.showTestReportSummary(projectId, pipelineId);
      const total = report.total?.count ?? 0;
      const success = report.total?.success ?? 0;
      if (total === 0) return null;
      return { total, success };
    } catch {
      return null;
    }
  }
}
