export interface AuthorTrend {
  recentScores: number[];
  slope: number;
  projectedNextScore: number | null;
  label: "improving" | "declining" | "stable" | "insufficient-data";
}

export interface AuthorSummary {
  username: string;
  name: string | null;
  trend: AuthorTrend;
}

export interface Finding {
  id: number;
  severity: "minor" | "major" | "critical";
  category?: string;
  file?: string;
  line?: number;
  issue: string;
  suggestion?: string;
  vote: "up" | "down" | null;
  note: string | null;
  tags: string[];
  /** Only set on the review-detail page: posted as its own GitLab thread, so decisions can sync back. */
  has_thread?: boolean;
  posted?: boolean;
  sync_error?: string | null;
  /** Notes on the finding's own GitLab thread (exact). */
  replies: ThreadNote[];
  /** Mined human comments on the same file within a few lines (fuzzy match). */
  nearby: ThreadNote[];
}

export interface ThreadNote {
  author_username: string;
  body: string;
  created_at: string;
}

export interface ScoreEntry {
  id: number;
  merge_request_id: number;
  scored_at: string;
  final_score: number;
  category_scores: Record<string, number>;
  findings: Finding[];
  source: string;
  model_used: string | null;
  mr_iid: number;
  project_id: number;
}

export interface CorrectionEntry {
  id: number;
  merge_request_id: number;
  category: string | null;
  original_score: number;
  corrected_score: number;
  corrected_note: string | null;
  reason: string;
  created_at: string;
  mr_iid: number;
  project_id: number;
  project_path: string;
}

export interface CommentEntry {
  id: number;
  merge_request_id: number;
  author_username: string;
  body: string;
  file: string | null;
  line: number | null;
  created_at: string;
}

export interface InsightEntry {
  id: number;
  author_username: string | null;
  project_id: number | null;
  project_path: string | null;
  category: string | null;
  insight_text: string;
  evidence_mr_ids_json: string;
  created_at: string;
}

export interface ProjectEntry {
  id: number;
  path_with_namespace: string;
  name: string;
}

export interface AuthorDetail {
  username: string;
  scores: ScoreEntry[];
  corrections: CorrectionEntry[];
  comments: CommentEntry[];
  insights: InsightEntry[];
  trend: AuthorTrend;
}

export interface CommentVolumeEntry {
  author_username: string;
  comment_count: number;
  mr_count: number;
}

export interface ReviewSummary {
  score_id: number;
  merge_request_id: number;
  project_id: number;
  project_path: string | null;
  mr_iid: number;
  author_username: string;
  title: string;
  source: string;
  final_score: number;
  scored_at: string;
  correction_count: number;
}

export interface MergeRequestMeta {
  id: number;
  project_id: number;
  project_path: string | null;
  mr_iid: number;
  author_username: string;
  title: string;
  sha: string;
  merged_at: string | null;
}

export interface ReviewDetail {
  mr: MergeRequestMeta;
  scores: ScoreEntry[];
  corrections: CorrectionEntry[];
  comments: CommentEntry[];
  findings: Finding[];
  zoneHits: ZoneHit[];
}

export type ZoneLevel = "red" | "amber" | "green";

export interface ZoneHit {
  id: number;
  merge_request_id: number;
  zone_id: string;
  level: ZoneLevel;
  files: string[];
  impact: "none" | "low" | "high" | null;
  verdict: string | null;
  vote: "up" | "down" | null;
  vote_note: string | null;
  created_at: string;
}

export interface ProjectZoneHit extends ZoneHit {
  mr_iid: number;
  title: string;
  author_username: string;
}

export interface ProjectZones {
  hits: ProjectZoneHit[];
  /** Findings tagged danger-zone — the human-taught red zone fed into the next review. */
  flagged: { file: string; issue: string; merge_request_id: number; mr_iid: number }[];
}

export interface QueryFindingEntry extends Finding {
  merge_request_id: number;
  mr_iid: number;
  project_id: number;
  project_path: string | null;
  author_username: string;
}

export interface FindingsFilter {
  project?: number;
  author?: string;
  tag?: string;
}

export interface FindingVoteInput {
  vote: "up" | "down";
  note: string;
  adjustScore: boolean;
  category?: string | null;
  correctedScore?: number;
}

/** Outcome of mirroring a vote/tag change to the finding's GitLab thread. */
export interface SyncResult {
  /** Missing only when the server predates GitLab sync (stale dashboard process). */
  synced?: boolean;
  error?: string;
}

export interface CorrectionPatch {
  category: string | null;
  correctedScore: number;
  reason: string;
  correctedNote: string | null;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json() as Promise<T>;
}

async function sendJson<T = void>(url: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json() as Promise<T>;
}

const syncQs = (sync: boolean) => (sync ? "?sync=1" : "");

export const api = {
  authors: () => getJson<AuthorSummary[]>("/api/authors"),
  authorDetail: (username: string) => getJson<AuthorDetail>(`/api/authors/${encodeURIComponent(username)}`),
  insights: (author?: string) => getJson<InsightEntry[]>(`/api/insights${author ? `?author=${encodeURIComponent(author)}` : ""}`),
  deleteInsight: (id: number) => sendJson(`/api/insights/${id}`, "DELETE"),
  commentVolume: () => getJson<CommentVolumeEntry[]>("/api/comment-volume"),
  projects: () => getJson<ProjectEntry[]>("/api/projects"),
  reviews: () => getJson<ReviewSummary[]>("/api/reviews"),
  reviewDetail: (mergeRequestId: number) => getJson<ReviewDetail>(`/api/reviews/${mergeRequestId}`),
  deleteReview: (mergeRequestId: number) => sendJson(`/api/reviews/${mergeRequestId}`, "DELETE"),
  deleteScore: (scoreId: number) => sendJson(`/api/scores/${scoreId}`, "DELETE"),
  updateCorrection: (id: number, patch: CorrectionPatch) => sendJson(`/api/corrections/${id}`, "PATCH", patch),
  deleteCorrection: (id: number) => sendJson(`/api/corrections/${id}`, "DELETE"),
  voteFinding: (findingId: number, vote: FindingVoteInput, sync: boolean) =>
    sendJson<SyncResult>(`/api/findings/${findingId}/vote${syncQs(sync)}`, "POST", vote),
  unvoteFinding: (findingId: number, sync: boolean) => sendJson<SyncResult>(`/api/findings/${findingId}/vote${syncQs(sync)}`, "DELETE"),
  addFindingTag: (findingId: number, tag: string, sync: boolean) =>
    sendJson<SyncResult>(`/api/findings/${findingId}/tags${syncQs(sync)}`, "POST", { tag }),
  removeFindingTag: (findingId: number, tag: string, sync: boolean) =>
    sendJson<SyncResult>(`/api/findings/${findingId}/tags/${encodeURIComponent(tag)}${syncQs(sync)}`, "DELETE"),
  resyncFinding: (findingId: number) => sendJson<SyncResult>(`/api/findings/${findingId}/sync`, "POST"),
  zones: (projectId: number) => getJson<ProjectZones>(`/api/zones?project=${projectId}`),
  voteZoneHit: (id: number, vote: "up" | "down", note: string) => sendJson(`/api/zone-hits/${id}/vote`, "POST", { vote, note }),
  unvoteZoneHit: (id: number) => sendJson(`/api/zone-hits/${id}/vote`, "DELETE"),
  findings: (filter: FindingsFilter) => {
    const params = new URLSearchParams();
    if (filter.project != null) params.set("project", String(filter.project));
    if (filter.author) params.set("author", filter.author);
    if (filter.tag) params.set("tag", filter.tag);
    const qs = params.toString();
    return getJson<QueryFindingEntry[]>(`/api/findings${qs ? `?${qs}` : ""}`);
  },
};
