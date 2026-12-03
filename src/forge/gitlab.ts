import { Gitlab } from "@gitbeaker/rest";

import type { DiscussionComment, FindingPosition, ForgeClient, ForgeProject, JobSummary, MrMetadata, PastMrNote, ProjectMrSummary, ProjectRef } from "./types.js";
import { PR_SCORE_LABEL, PR_SCORE_MARKER } from "./types.js";

interface DiscussionNotePosition {
  new_path?: string;
  old_path?: string;
  new_line?: string;
  old_line?: string;
}

export class GitLabForge implements ForgeClient {
  readonly type = "gitlab" as const;
  readonly host: string;
  private api: Gitlab;

  /** `url`: the instance base URL ("https://gitlab.com", "https://host/gitlab"). */
  constructor(opts: { url: string; token: string }) {
    this.host = new URL(opts.url).host.toLowerCase();
    this.api = new Gitlab({ host: opts.url, token: opts.token });
  }

  async getMergeRequest(projectId: ProjectRef, mrIid: number): Promise<MrMetadata> {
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
      diffRefs: {
        baseSha: mr.diff_refs?.base_sha ?? "",
        startSha: mr.diff_refs?.start_sha ?? "",
        headSha: mr.diff_refs?.head_sha ?? "",
      },
    };
  }

  private meId?: Promise<number | null>;

  /**
   * Our own score note. Anyone on the MR can post a note containing the marker, so match on
   * author too. If the token can't read its own user, `strict` (re-review state) finds nothing,
   * and the upsert falls back to the first marker note as before.
   */
  private async ownScoreNote(projectId: ProjectRef, mrIid: number, strict: boolean) {
    this.meId ??= this.getCurrentUser().then(
      (u) => u.id,
      () => null,
    );
    const meId = await this.meId;
    if (meId === null && strict) return undefined;
    const notes = await this.api.MergeRequestNotes.all(projectId, mrIid);
    return notes.find(
      (n) => typeof n.body === "string" && n.body.includes(PR_SCORE_MARKER) && (meId === null || (n.author as { id?: number } | undefined)?.id === meId),
    );
  }

  async getOwnPrScoreNote(projectId: ProjectRef, mrIid: number): Promise<string | null> {
    return ((await this.ownScoreNote(projectId, mrIid, true))?.body as string | undefined) ?? null;
  }

  async removeLabel(projectId: ProjectRef, mrIid: number, label: string): Promise<void> {
    try {
      await this.api.MergeRequests.edit(projectId, mrIid, { removeLabels: label });
    } catch (err) {
      console.warn(`[yolont] could not remove '${label}' label: ${(err as Error).message}`);
    }
  }

  async upsertPrScoreNote(projectId: ProjectRef, mrIid: number, body: string): Promise<void> {
    const existing = await this.ownScoreNote(projectId, mrIid, false);
    if (existing) {
      await this.api.MergeRequestNotes.edit(projectId, mrIid, existing.id, { body });
    } else {
      await this.api.MergeRequestNotes.create(projectId, mrIid, body);
    }
  }

  /** Best-effort: `add_labels` keeps existing labels, and GitLab creates the project label on
   * first use. A token without label rights shouldn't fail an otherwise-posted review. */
  async markReviewed(projectId: ProjectRef, mrIid: number): Promise<boolean> {
    try {
      await this.api.MergeRequests.edit(projectId, mrIid, { addLabels: PR_SCORE_LABEL });
      return true;
    } catch (err) {
      console.warn(`[yolont] could not add '${PR_SCORE_LABEL}' label: ${(err as Error).message}`);
      return false;
    }
  }

  /** All notes on an MR that carry our marker, oldest first — used for history rebuild. */
  async listPrScoreNotes(projectId: ProjectRef, mrIid: number): Promise<PastMrNote[]> {
    const notes = await this.api.MergeRequestNotes.all(projectId, mrIid);
    return notes
      .filter((n) => typeof n.body === "string" && n.body.includes(PR_SCORE_MARKER))
      .map((n) => ({ mrIid, body: n.body as string, createdAt: (n.created_at as string) ?? "" }));
  }

  /** Past MRs by this author across all projects the token can see, newest first. */
  async listAuthorMergeRequests(authorUsername: string, limit = 20): Promise<{ projectId: ProjectRef; iid: number }[]> {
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
  async listPipelineJobs(projectId: ProjectRef, pipelineId: number): Promise<JobSummary[]> {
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
  async getMrDiffText(projectId: ProjectRef, mrIid: number): Promise<string> {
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
    projectId: ProjectRef,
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
   * `human_review_comments` table. Caller is responsible for excluding the Yolont
   * bot's own notes (see getCurrentUser) since a bot's Yolont comment is itself a
   * non-system note and would otherwise be mined as "human" signal.
   */
  async listMrDiscussions(projectId: ProjectRef, mrIid: number): Promise<DiscussionComment[]> {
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

  /**
   * Posts one finding as its own discussion thread — repliable by the contributor,
   * unlike the single aggregate note from upsertPrScoreNote. `position` pins it to a
   * diff line (from MrMetadata.diffRefs, captured at review time); omit it to post a
   * general (still repliable) discussion for a finding with no file/line.
   *
   * `oldLine` matters: GitLab rejects a position with only `new_line` unless that line
   * was actually added — a comment on an unchanged/context line needs `old_line` too (see
   * resolveDiffPosition in src/git.ts, which is what callers should use to compute this).
   */
  async postFindingDiscussion(
    projectId: ProjectRef,
    mrIid: number,
    body: string,
    position?: FindingPosition,
  ): Promise<{ discussionId: string; noteId: number }> {
    const discussion = await this.api.MergeRequestDiscussions.create(projectId, mrIid, body, {
      position: position
        ? {
            baseSha: position.baseSha,
            startSha: position.startSha,
            headSha: position.headSha,
            newPath: position.filePath,
            newLine: String(position.line),
            ...(position.oldLine != null ? { oldLine: String(position.oldLine) } : {}),
            positionType: "text",
          }
        : undefined,
    });
    return { discussionId: String(discussion.id), noteId: discussion.notes?.[0]?.id as number };
  }

  /** Replies on a discussion thread, or edits our earlier reply in place when `noteId` is
   * given. Falls back to a fresh reply if that note is gone (e.g. deleted by hand in GitLab).
   * Returns the note id to keep for the next edit. */
  async upsertDiscussionReply(projectId: ProjectRef, mrIid: number, discussionId: string, body: string, noteId?: number | null): Promise<number> {
    if (noteId != null) {
      try {
        await this.api.MergeRequestDiscussions.editNote(projectId, mrIid, discussionId, noteId, { body });
        return noteId;
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    const note = await this.api.MergeRequestDiscussions.addNote(projectId, mrIid, discussionId, body);
    return note.id;
  }

  async deleteDiscussionReply(projectId: ProjectRef, mrIid: number, discussionId: string, noteId: number): Promise<void> {
    try {
      await this.api.MergeRequestDiscussions.removeNote(projectId, mrIid, discussionId, noteId);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async resolveDiscussion(projectId: ProjectRef, mrIid: number, discussionId: string, resolved: boolean): Promise<void> {
    await this.api.MergeRequestDiscussions.resolve(projectId, mrIid, discussionId, resolved);
  }

  /** Like listMrDiscussions, but keeps notes grouped by their discussion thread — used by
   * the local sync-replies command to find replies on a specific tracked finding thread. */
  async listMrDiscussionThreads(projectId: ProjectRef, mrIid: number): Promise<{ discussionId: string; notes: DiscussionComment[] }[]> {
    const discussions = await this.api.MergeRequestDiscussions.all(projectId, mrIid);
    return discussions.map((discussion) => ({
      discussionId: String(discussion.id),
      notes: (discussion.notes ?? [])
        .filter((note) => !note.system)
        .map((note) => {
          const position = (note as { position?: DiscussionNotePosition }).position;
          return {
            id: note.id,
            authorUsername: note.author?.username ?? "unknown",
            body: note.body ?? "",
            system: false,
            createdAt: note.created_at ?? "",
            file: position?.new_path ?? position?.old_path,
            line: position?.new_line ? Number(position.new_line) : position?.old_line ? Number(position.old_line) : undefined,
          };
        }),
    }));
  }

  /** Used once at the start of a mining run to identify (and exclude) the bot's own notes. */
  async getCurrentUser(): Promise<{ username: string; id: number }> {
    const user = await this.api.Users.showCurrentUser();
    return { username: user.username, id: user.id };
  }

  async getProject(projectId: ProjectRef): Promise<ForgeProject> {
    const project = await this.api.Projects.show(projectId);
    return { id: project.id, pathWithNamespace: project.path_with_namespace, name: project.name, webUrl: project.web_url, defaultBranch: project.default_branch };
  }

  async listFiles(projectId: ProjectRef, ref: string): Promise<string[]> {
    // ponytail: capped at 20 pages (2000 entries) — enough to sample from; huge monorepos get a partial tree.
    const tree = await this.api.Repositories.allRepositoryTrees(projectId, { ref, recursive: true, perPage: 100, maxPages: 20 });
    return (tree as { path: string; type: string }[]).filter((e) => e.type === "blob").map((e) => e.path);
  }

  async readFile(projectId: ProjectRef, path: string, ref: string): Promise<string | null> {
    try {
      const raw = await this.api.RepositoryFiles.showRaw(projectId, path, ref);
      return typeof raw === "string" ? raw : await (raw as Blob).text();
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  /** Best-effort: returns null if the pipeline has no test report (not all repos publish one). */
  async getTestReportSummary(projectId: ProjectRef, pipelineId: number): Promise<{ total: number; success: number } | null> {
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

  async openOrUpdateChangeRequest(projectId: ProjectRef, opts: { sourceBranch: string; targetBranch: string; title: string; description: string }): Promise<{ url: string; created: boolean }> {
    const open = await this.api.MergeRequests.all({ projectId, sourceBranch: opts.sourceBranch, targetBranch: opts.targetBranch, state: "opened" });
    const mr = open[0];
    if (mr) {
      await this.api.MergeRequests.edit(projectId, mr.iid, { description: opts.description });
      return { url: (mr.web_url as string) ?? "", created: false };
    }
    const created = await this.api.MergeRequests.create(projectId, opts.sourceBranch, opts.targetBranch, opts.title, { description: opts.description, removeSourceBranch: true });
    return { url: (created.web_url as string) ?? "", created: true };
  }
}

function isNotFound(err: unknown): boolean {
  return (err as { cause?: { response?: { status?: number } } }).cause?.response?.status === 404;
}
