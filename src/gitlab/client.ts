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
