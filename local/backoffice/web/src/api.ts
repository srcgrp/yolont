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
  severity: "minor" | "major" | "critical";
  file?: string;
  line?: number;
  issue: string;
  suggestion?: string;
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

async function sendJson(url: string, method: string, body?: unknown): Promise<void> {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
}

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
};
