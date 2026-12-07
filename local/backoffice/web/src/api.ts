export interface AuthorTrend {
  recentScores: number[];
  slope: number;
  projectedNextScore: number | null;
  label: "improving" | "declining" | "stable" | "insufficient-data";
}

/** A person is (git host, username): the same username on two hosts is two people. */
export interface AuthorKey {
  host: string;
  username: string;
}

export interface AuthorSummary extends AuthorKey {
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
  /** Set when verification ran (PRD 03): nits cost less; findings_json also carries the vote. */
  tier?: "important" | "nit" | null;
  verification?: { votes: number; agree: number; verdict: "real" | "nit" | "disputed" };
  vote: "up" | "down" | null;
  note: string | null;
  tags: string[];
  /** Only set on the review-detail page: posted as its own GitLab thread, so decisions can sync back. */
  has_thread?: boolean;
  /** The thread was posted from this machine; a teammate's (imported) thread is read-only. */
  own_thread?: boolean;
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
  /** Findings verification dropped, with the voters' reasons. */
  rejected?: RejectedFinding[];
  source: string;
  model_used: string | null;
  mr_iid: number;
  project_id: number;
}

export interface RejectedFinding {
  category: string;
  severity: "minor" | "major" | "critical";
  file?: string;
  line?: number;
  issue: string;
  reasons: string[];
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
  /** Set once it was added to memory from the panel. */
  insight_id?: number | null;
}

export interface InsightEntry {
  id: number;
  author_username: string | null;
  host: string | null;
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

export interface AuthorDetail extends AuthorKey {
  scores: ScoreEntry[];
  corrections: CorrectionEntry[];
  comments: CommentEntry[];
  insights: InsightEntry[];
  trend: AuthorTrend;
}

export interface CommentVolumeEntry {
  host: string | null;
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
  /** feature, bugfix, refactor, … (null = not classified) */
  change_type: string | null;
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
  author?: AuthorKey;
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

/** Per-start access token: arrives once as ?token=, kept for this tab only, stripped from the URL. */
function accessToken(): string {
  const fromUrl = new URLSearchParams(location.search).get("token");
  if (fromUrl) {
    try {
      sessionStorage.setItem("yolont-token", fromUrl);
    } catch {
      /* storage blocked: the in-memory copy below still works for this page load */
    }
    history.replaceState(null, "", location.pathname + location.hash);
    memToken = fromUrl;
  }
  try {
    return memToken ?? sessionStorage.getItem("yolont-token") ?? "";
  } catch {
    return memToken ?? "";
  }
}
let memToken: string | null = null;
accessToken();

/** Server's own error message when it sent one (400s carry the reason to show the user). */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
  }
}

async function request<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${accessToken()}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event("yolont-unauthorized"));
    throw new ApiError(typeof data.error === "string" ? data.error : `${url}: ${res.status}`, res.status, data);
  }
  return data as T;
}

/** The panel-wide source filter (team data repo name, "_local", or "" = all), sent on every read. */
let activeSource = "";
export const setActiveSource = (s: string) => {
  activeSource = s;
};
const FILTERED = /^\/api\/(authors|reviews|findings|insights|projects|comment-volume)(\?|$)/;
const withSource = (url: string) => (activeSource && FILTERED.test(url) ? `${url}${url.includes("?") ? "&" : "?"}source=${encodeURIComponent(activeSource)}` : url);
const getJson = <T,>(url: string) => request<T>(withSource(url));
const sendJson = <T = void,>(url: string, method: string, body?: unknown) => request<T>(url, method, body);

const syncQs = (sync: boolean) => (sync ? "?sync=1" : "");

// ---- settings + project setup (Phase 5) ----

export type ForgeType = "gitlab" | "github";
export type Provider = "anthropic" | "openai-compatible" | "ollama";
export type Step = "forge" | "llm" | "conventions" | "zones" | "weights";

export interface Settings {
  secretBackend: string;
  shellOverride: string | null;
  defaultForge: string | null;
  forges: { host: string; type: ForgeType; url: string | null; token: string | null; tokenSource: "saved" | "env" | null; tokenHelp: string }[];
  defaultLlmProfile: string | null;
  llmProfiles: { name: string; provider: Provider; model: string; baseUrl?: string; key: string | null }[];
  providerPresets: { label: string; provider: Provider; name: string; baseUrl?: string; model?: string; hint?: string }[];
  weightPresets: Record<string, { label: string; weights: Record<string, number> }>;
}

export interface ProjectSetup {
  host: string;
  path: string;
  projectId: number | null;
  missing: Step[];
  conventions: { path: string | null; fromRepo: boolean; text: string | null; maxLines: number };
  zones: { path: string | null; fromRepo: boolean; graph: string | null; text: string | null; skipped: boolean };
  weights: { weights: Record<string, number>; threshold: number; maxRounds: number; rubricPath: string; fromRepo: boolean };
  llmReady: boolean;
}

export interface ReplayRow {
  mergeRequestId: number;
  mrIid: number;
  title: string | null;
  scoredAt: string;
  oldScore: number;
  newScore: number;
  oldPass: boolean;
  newPass: boolean;
  overridden: boolean;
}

export interface ProfileInput {
  name?: string;
  provider: Provider;
  model: string;
  baseUrl?: string;
  key?: string;
  makeDefault?: boolean;
}

type P = { host: string; path: string };

export const setupApi = {
  settings: () => getJson<Settings>("/api/settings"),
  detect: (address: string) => getJson<{ host: string; projectPath: string; type: ForgeType | null; known: boolean; tokenHelp: string | null }>(`/api/settings/detect?address=${encodeURIComponent(address)}`),
  testForge: (b: { host: string; type: ForgeType; token?: string; projectPath?: string }) => sendJson<{ ok: boolean; username?: string; project?: string | null; error?: string }>("/api/settings/forges/test", "POST", b),
  saveForge: (b: { host: string; type: ForgeType; token?: string }) => sendJson("/api/settings/forges", "POST", b),
  removeForge: (host: string) => sendJson(`/api/settings/forges?host=${encodeURIComponent(host)}`, "DELETE"),
  testLlm: (b: ProfileInput) => sendJson<{ ok: boolean; ms: number; error?: string }>("/api/settings/llm/test", "POST", b),
  saveLlm: (b: ProfileInput) => sendJson("/api/settings/llm", "POST", b),
  defaultLlm: (name: string) => sendJson("/api/settings/llm/default", "POST", { name }),
  removeLlm: (name: string) => sendJson(`/api/settings/llm?name=${encodeURIComponent(name)}`, "DELETE"),

  projects: () => getJson<{ id: number; host: string; path: string }[]>("/api/setup/projects"),
  /** Checked with the project's git host (your saved token), then remembered. */
  addProject: (address: string) => sendJson<{ id: number; host: string; path: string }>("/api/setup/projects", "POST", { address }),
  deleteConventions: (p: P) => sendJson<{ removed: string[] }>(`/api/setup/conventions?host=${encodeURIComponent(p.host)}&path=${encodeURIComponent(p.path)}`, "DELETE"),
  deleteZones: (p: P) => sendJson<{ removed: string[] }>(`/api/setup/zones?host=${encodeURIComponent(p.host)}&path=${encodeURIComponent(p.path)}`, "DELETE"),
  project: (p: P) => getJson<ProjectSetup>(`/api/setup/project?host=${encodeURIComponent(p.host)}&path=${encodeURIComponent(p.path)}`),
  saveConventions: (p: P, text: string) => sendJson<{ path: string }>("/api/setup/conventions", "PUT", { ...p, text }),
  suggestConventions: (p: P) => sendJson<{ stack: string[]; file: string; text: string }>("/api/setup/conventions/suggest", "POST", p),
  planConventions: (p: P) => sendJson<{ source: string; local: boolean; stack: string[]; files: string[] }>("/api/setup/conventions/plan", "POST", p),
  generateConventions: (p: P, files: string[], allowUnscanned = false) =>
    sendJson<{ summary: string; conventions: string; dropped: string[]; sent: string[]; scannerFailed: boolean }>("/api/setup/conventions/generate", "POST", { ...p, files, allowUnscanned }),
  saveZones: (p: P, text: string) => sendJson<{ path: string | null; skipped: boolean }>("/api/setup/zones", "PUT", { ...p, text }),
  draftZones: (p: P) => sendJson<{ yaml: string; matched: Record<string, number>; templates: string[]; stack: string[] }>("/api/setup/zones/draft", "POST", p),
  skipZones: (p: P) => sendJson("/api/setup/zones/skip", "POST", p),
  saveWeights: (p: P, weights: Record<string, number> | null, threshold?: number, maxRounds?: number) =>
    sendJson("/api/setup/weights", "PUT", { ...p, weights, threshold, maxRounds }),
  replay: (p: P, weights: Record<string, number>, threshold: number) => sendJson<{ rows: ReplayRow[]; skipped: number }>("/api/setup/weights/replay", "POST", { ...p, weights, threshold }),
};

export const api = {
  sources: () => request<{ name: string; url: string }[]>("/api/sources"),
  syncStatus: () => request<{ name: string; toSend: number | null; waiting: number; last: { at: string; summary: string; error: boolean } | null }[]>("/api/sync"),
  syncNow: () => sendJson<{ name: string; summary: string; error: string | null }[]>("/api/sync", "POST"),
  resetToMain: () => sendJson<{ name: string; summary: string; error: string | null }[]>("/api/sync/reset", "POST"),
  authors: () => getJson<AuthorSummary[]>("/api/authors"),
  authorDetail: (a: AuthorKey) => getJson<AuthorDetail>(`/api/authors/${encodeURIComponent(a.username)}?host=${encodeURIComponent(a.host)}`),
  insights: (author?: string) => getJson<InsightEntry[]>(`/api/insights${author ? `?author=${encodeURIComponent(author)}` : ""}`),
  deleteInsight: (id: number) => sendJson(`/api/insights/${id}`, "DELETE"),
  commentToInsight: (commentId: number, text: string) => sendJson<{ insightId: number }>(`/api/comments/${commentId}/insight`, "POST", { text }),
  commentVolume: () => getJson<CommentVolumeEntry[]>("/api/comment-volume"),
  projects: () => getJson<ProjectEntry[]>("/api/projects"),
  reviews: () => getJson<ReviewSummary[]>("/api/reviews"),
  reviewDetail: (mergeRequestId: number) => getJson<ReviewDetail>(`/api/reviews/${mergeRequestId}`),
  deleteReview: (mergeRequestId: number) => sendJson(`/api/reviews/${mergeRequestId}`, "DELETE"),
  syncReplies: (mergeRequestId: number) =>
    sendJson<{ tracked: number; newReplies: number; updatedReplies: number; threads: number; summary: string }>(`/api/reviews/${mergeRequestId}/sync-replies`, "POST"),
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
    if (filter.author) {
      params.set("author", filter.author.username);
      params.set("authorHost", filter.author.host);
    }
    if (filter.tag) params.set("tag", filter.tag);
    const qs = params.toString();
    return getJson<QueryFindingEntry[]>(`/api/findings${qs ? `?${qs}` : ""}`);
  },
};
