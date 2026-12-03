// Stable contract, not branding: existing MR/PR comments are found (and updated, and mined for
// author history) by this exact string. Renaming it would orphan every past comment.
export const PR_SCORE_MARKER = "<!-- pr-score:v1 -->";

/** Added to an MR/PR once a score is posted, so the forge's list can filter reviewed vs not. */
export const PR_SCORE_LABEL = "llm-reviewed";

export type ForgeType = "gitlab" | "github";

/** GitLab: numeric id or "group/sub/project". GitHub: numeric repo id or "owner/repo". */
export type ProjectRef = number | string;

export interface MrMetadata {
  projectId: ProjectRef;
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
  diffRefs: { baseSha: string; startSha: string; headSha: string };
}

export interface JobSummary {
  name: string;
  /** Normalized: "success" | "failed" | anything else (= not conclusive). */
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

export interface ForgeProject {
  /** Numeric forge id — what the DB stores as forge_project_id. */
  id: number;
  pathWithNamespace: string;
  name: string;
  /** Project home page, for file links in comments. */
  webUrl: string;
  defaultBranch: string;
}

export interface FindingPosition {
  baseSha: string;
  startSha: string;
  headSha: string;
  filePath: string;
  /** New-file line (see resolveDiffPosition). */
  line: number;
  /** Set for an unchanged context line — GitLab needs it, GitHub ignores it. */
  oldLine?: number;
}

/** One git host. GitLab "MR iid" and GitHub "PR number" are both `mrIid` here. */
export interface ForgeClient {
  readonly type: ForgeType;
  /** Web host ("github.com", "git.example.com:8443") — the identity key, never the API host. */
  readonly host: string;
  getMergeRequest(project: ProjectRef, mrIid: number): Promise<MrMetadata>;
  upsertPrScoreNote(project: ProjectRef, mrIid: number, body: string): Promise<void>;
  markReviewed(project: ProjectRef, mrIid: number): Promise<boolean>;
  /** Body of the score comment upsertPrScoreNote edits (our own), or null. Re-review state lives in it. */
  getOwnPrScoreNote(project: ProjectRef, mrIid: number): Promise<string | null>;
  /** Best-effort: a missing label or missing rights only logs. */
  removeLabel(project: ProjectRef, mrIid: number, label: string): Promise<void>;
  listPrScoreNotes(project: ProjectRef, mrIid: number): Promise<PastMrNote[]>;
  /** `within`: limit to this project where the forge's search would otherwise span every repo. */
  listAuthorMergeRequests(authorUsername: string, limit?: number, within?: ProjectRef): Promise<{ projectId: ProjectRef; iid: number }[]>;
  listPipelineJobs(project: ProjectRef, pipelineId: number): Promise<JobSummary[]>;
  getTestReportSummary(project: ProjectRef, pipelineId: number): Promise<{ total: number; success: number } | null>;
  getMrDiffText(project: ProjectRef, mrIid: number): Promise<string>;
  listProjectMergeRequests(project: ProjectRef, opts?: { state?: "merged" | "opened" | "closed" | "all"; maxPages?: number }): Promise<ProjectMrSummary[]>;
  listMrDiscussions(project: ProjectRef, mrIid: number): Promise<DiscussionComment[]>;
  postFindingDiscussion(project: ProjectRef, mrIid: number, body: string, position?: FindingPosition): Promise<{ discussionId: string; noteId: number }>;
  upsertDiscussionReply(project: ProjectRef, mrIid: number, discussionId: string, body: string, noteId?: number | null): Promise<number>;
  deleteDiscussionReply(project: ProjectRef, mrIid: number, discussionId: string, noteId: number): Promise<void>;
  resolveDiscussion(project: ProjectRef, mrIid: number, discussionId: string, resolved: boolean): Promise<void>;
  listMrDiscussionThreads(project: ProjectRef, mrIid: number): Promise<{ discussionId: string; notes: DiscussionComment[] }[]>;
  getCurrentUser(): Promise<{ username: string; id: number }>;
  getProject(project: ProjectRef): Promise<ForgeProject>;
  /** Every file path at `ref` (blobs only). May be partial on huge repos. */
  listFiles(project: ProjectRef, ref: string): Promise<string[]>;
  /** File content at `ref`, or null if missing. */
  readFile(project: ProjectRef, path: string, ref: string): Promise<string | null>;
  /** The open MR/PR from `sourceBranch`: updates its description, or opens one. */
  openOrUpdateChangeRequest(project: ProjectRef, opts: { sourceBranch: string; targetBranch: string; title: string; description: string }): Promise<{ url: string; created: boolean }>;
}

/** "MR !12" / "PR #12" — for user-facing text. */
export function changeLabel(type: ForgeType, n: number): string {
  return type === "github" ? `PR #${n}` : `MR !${n}`;
}
