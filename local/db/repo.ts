import type { DatabaseSync } from "node:sqlite";

export interface MergeRequestRow {
  id: number;
  mined_discussions_at: string | null;
}

export function upsertProject(db: DatabaseSync, project: { id: number; pathWithNamespace: string; name: string }): void {
  db.prepare(
    `INSERT INTO projects (id, path_with_namespace, name) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET path_with_namespace = excluded.path_with_namespace, name = excluded.name`,
  ).run(project.id, project.pathWithNamespace, project.name);
}

export function upsertAuthor(db: DatabaseSync, username: string): void {
  db.prepare(`INSERT INTO authors (username) VALUES (?) ON CONFLICT(username) DO NOTHING`).run(username);
}

export function upsertMergeRequest(
  db: DatabaseSync,
  mr: {
    projectId: number;
    mrIid: number;
    authorUsername: string;
    sha: string;
    title: string;
    mergedAt: string | null;
    source: "backfill" | "live";
  },
): MergeRequestRow {
  upsertAuthor(db, mr.authorUsername);
  const row = db
    .prepare(
      `INSERT INTO merge_requests (project_id, mr_iid, author_username, sha, title, merged_at, source)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, mr_iid) DO UPDATE SET sha = excluded.sha, title = excluded.title, merged_at = excluded.merged_at
       RETURNING id, mined_discussions_at`,
    )
    .get(mr.projectId, mr.mrIid, mr.authorUsername, mr.sha, mr.title, mr.mergedAt, mr.source) as unknown as MergeRequestRow;
  return row;
}

export function markDiscussionsMined(db: DatabaseSync, mergeRequestId: number): void {
  db.prepare(`UPDATE merge_requests SET mined_discussions_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(
    mergeRequestId,
  );
}

export function insertHumanComment(
  db: DatabaseSync,
  c: { mergeRequestId: number; authorUsername: string; body: string; file?: string; line?: number; createdAt: string },
): void {
  db.prepare(
    `INSERT INTO human_review_comments (merge_request_id, author_username, body, file, line, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(c.mergeRequestId, c.authorUsername, c.body, c.file ?? null, c.line ?? null, c.createdAt);
}

export function upsertScore(
  db: DatabaseSync,
  s: {
    mergeRequestId: number;
    scoredAt: string;
    finalScore: number;
    categoryScores: Record<string, number>;
    findings: unknown;
    source: "llm_backfill" | "llm_live";
    modelUsed?: string;
  },
): void {
  db.prepare(
    `INSERT INTO scores (merge_request_id, scored_at, final_score, category_scores_json, findings_json, source, model_used)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(merge_request_id, source) DO UPDATE SET
       scored_at = excluded.scored_at,
       final_score = excluded.final_score,
       category_scores_json = excluded.category_scores_json,
       findings_json = excluded.findings_json,
       model_used = excluded.model_used`,
  ).run(
    s.mergeRequestId,
    s.scoredAt,
    s.finalScore,
    JSON.stringify(s.categoryScores),
    JSON.stringify(s.findings),
    s.source,
    s.modelUsed ?? null,
  );
}

export function insertCorrection(
  db: DatabaseSync,
  c: {
    mergeRequestId: number;
    category: string | null;
    originalScore: number;
    correctedScore: number;
    reason: string;
    correctedNote?: string;
  },
): void {
  db.prepare(
    `INSERT INTO corrections (merge_request_id, category, original_score, corrected_score, reason, corrected_note) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(c.mergeRequestId, c.category, c.originalScore, c.correctedScore, c.reason, c.correctedNote ?? null);
}

export function insertInsight(
  db: DatabaseSync,
  i: {
    authorUsername: string | null;
    projectId: number | null;
    category: string | null;
    insightText: string;
    evidenceMrIds: number[];
  },
): void {
  db.prepare(
    `INSERT INTO insights (author_username, project_id, category, insight_text, evidence_mr_ids_json) VALUES (?, ?, ?, ?, ?)`,
  ).run(i.authorUsername, i.projectId, i.category, i.insightText, JSON.stringify(i.evidenceMrIds));
}

export interface AuthorRow {
  username: string;
  name: string | null;
}

export function listAuthors(db: DatabaseSync): AuthorRow[] {
  return db.prepare(`SELECT username, name FROM authors ORDER BY username`).all() as unknown as AuthorRow[];
}

export interface ScoreRow {
  id: number;
  merge_request_id: number;
  scored_at: string;
  final_score: number;
  category_scores_json: string;
  findings_json: string;
  source: string;
  model_used: string | null;
  mr_iid: number;
  project_id: number;
}

/** Latest score per MR for this author, oldest first — what trend.ts regresses over. */
export function listAuthorScores(db: DatabaseSync, authorUsername: string): ScoreRow[] {
  return db
    .prepare(
      `SELECT s.*, mr.mr_iid, mr.project_id FROM scores s
       JOIN merge_requests mr ON mr.id = s.merge_request_id
       WHERE mr.author_username = ?
       ORDER BY s.scored_at ASC`,
    )
    .all(authorUsername) as unknown as ScoreRow[];
}

export interface CorrectionRow {
  id: number;
  merge_request_id: number;
  category: string | null;
  original_score: number;
  corrected_score: number;
  reason: string;
  corrected_note: string | null;
  created_at: string;
  mr_iid: number;
  project_id: number;
  project_path: string;
}

export function listAuthorCorrections(
  db: DatabaseSync,
  authorUsername: string,
  limit = 20,
  projectId?: number,
): CorrectionRow[] {
  return db
    .prepare(
      `SELECT c.*, mr.mr_iid, mr.project_id, p.path_with_namespace AS project_path FROM corrections c
       JOIN merge_requests mr ON mr.id = c.merge_request_id
       LEFT JOIN projects p ON p.id = mr.project_id
       WHERE mr.author_username = ? AND (? IS NULL OR mr.project_id = ?)
       ORDER BY c.created_at DESC
       LIMIT ?`,
    )
    .all(authorUsername, projectId ?? null, projectId ?? null, limit) as unknown as CorrectionRow[];
}

export interface CommentRow {
  id: number;
  merge_request_id: number;
  author_username: string;
  body: string;
  file: string | null;
  line: number | null;
  created_at: string;
}

export function listAuthorComments(db: DatabaseSync, authorUsername: string): CommentRow[] {
  return db
    .prepare(
      `SELECT hrc.* FROM human_review_comments hrc
       JOIN merge_requests mr ON mr.id = hrc.merge_request_id
       WHERE mr.author_username = ?
       ORDER BY hrc.created_at DESC`,
    )
    .all(authorUsername) as unknown as CommentRow[];
}

/** Comment volume per author — the zero-LLM-cost effort signal available right after a plain backfill. */
export function commentVolumeByAuthor(db: DatabaseSync): { author_username: string; comment_count: number; mr_count: number }[] {
  return db
    .prepare(
      `SELECT mr.author_username, COUNT(hrc.id) AS comment_count, COUNT(DISTINCT mr.id) AS mr_count
       FROM merge_requests mr
       LEFT JOIN human_review_comments hrc ON hrc.merge_request_id = mr.id
       GROUP BY mr.author_username
       ORDER BY comment_count DESC`,
    )
    .all() as unknown as { author_username: string; comment_count: number; mr_count: number }[];
}

export interface InsightRow {
  id: number;
  author_username: string | null;
  project_id: number | null;
  project_path: string | null;
  category: string | null;
  insight_text: string;
  evidence_mr_ids_json: string;
  created_at: string;
}

/**
 * `authorUsername` unset = every author. `projectId` unset = every project (matches prior
 * behavior). When either is set, rows scoped to it OR marked global (NULL) are included —
 * global insights apply everywhere, project/author-specific ones don't leak elsewhere.
 */
export function listInsights(db: DatabaseSync, authorUsername?: string, projectId?: number): InsightRow[] {
  return db
    .prepare(
      `SELECT i.*, p.path_with_namespace AS project_path FROM insights i
       LEFT JOIN projects p ON p.id = i.project_id
       WHERE (? IS NULL OR i.author_username = ? OR i.author_username IS NULL)
         AND (? IS NULL OR i.project_id = ? OR i.project_id IS NULL)
       ORDER BY i.created_at DESC`,
    )
    .all(authorUsername ?? null, authorUsername ?? null, projectId ?? null, projectId ?? null) as unknown as InsightRow[];
}

export function deleteInsight(db: DatabaseSync, id: number): void {
  db.prepare(`DELETE FROM insights WHERE id = ?`).run(id);
}

export interface ReviewSummaryRow {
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

/** One row per (merge_request, source) score — a backfilled baseline and a live re-review
 * of the same MR are two distinct entries in this history, not a duplicate. */
export function listReviews(db: DatabaseSync): ReviewSummaryRow[] {
  return db
    .prepare(
      `SELECT s.id AS score_id, mr.id AS merge_request_id, mr.project_id, p.path_with_namespace AS project_path,
              mr.mr_iid, mr.author_username, mr.title, s.source, s.final_score, s.scored_at,
              (SELECT COUNT(*) FROM corrections c WHERE c.merge_request_id = mr.id) AS correction_count
       FROM scores s
       JOIN merge_requests mr ON mr.id = s.merge_request_id
       LEFT JOIN projects p ON p.id = mr.project_id
       ORDER BY s.scored_at DESC`,
    )
    .all() as unknown as ReviewSummaryRow[];
}

export interface MergeRequestDetailRow {
  id: number;
  project_id: number;
  project_path: string | null;
  mr_iid: number;
  author_username: string;
  title: string;
  sha: string;
  merged_at: string | null;
  source: string;
}

export function getMergeRequestById(db: DatabaseSync, id: number): MergeRequestDetailRow | undefined {
  return db
    .prepare(
      `SELECT mr.*, p.path_with_namespace AS project_path FROM merge_requests mr
       LEFT JOIN projects p ON p.id = mr.project_id
       WHERE mr.id = ?`,
    )
    .get(id) as unknown as MergeRequestDetailRow | undefined;
}

export function listScoresForMr(db: DatabaseSync, mergeRequestId: number): ScoreRow[] {
  return db
    .prepare(
      `SELECT s.*, mr.mr_iid, mr.project_id FROM scores s
       JOIN merge_requests mr ON mr.id = s.merge_request_id
       WHERE s.merge_request_id = ?
       ORDER BY s.scored_at DESC`,
    )
    .all(mergeRequestId) as unknown as ScoreRow[];
}

export function listCorrectionsForMr(db: DatabaseSync, mergeRequestId: number): CorrectionRow[] {
  return db
    .prepare(
      `SELECT c.*, mr.mr_iid, mr.project_id, p.path_with_namespace AS project_path FROM corrections c
       JOIN merge_requests mr ON mr.id = c.merge_request_id
       LEFT JOIN projects p ON p.id = mr.project_id
       WHERE c.merge_request_id = ?
       ORDER BY c.created_at DESC`,
    )
    .all(mergeRequestId) as unknown as CorrectionRow[];
}

export function listCommentsForMr(db: DatabaseSync, mergeRequestId: number): CommentRow[] {
  return db
    .prepare(`SELECT * FROM human_review_comments WHERE merge_request_id = ? ORDER BY created_at DESC`)
    .all(mergeRequestId) as unknown as CommentRow[];
}

export function deleteScore(db: DatabaseSync, scoreId: number): void {
  db.prepare(`DELETE FROM scores WHERE id = ?`).run(scoreId);
}

/** Wipes a review end to end — scores, corrections, and mined comments for this MR, then
 * the MR row itself. Use for a review that shouldn't have been recorded at all; to just
 * stop one bad score from skewing history/memory, delete the score (or correction) alone. */
export function deleteMergeRequest(db: DatabaseSync, mergeRequestId: number): void {
  db.prepare(`DELETE FROM corrections WHERE merge_request_id = ?`).run(mergeRequestId);
  db.prepare(`DELETE FROM scores WHERE merge_request_id = ?`).run(mergeRequestId);
  db.prepare(`DELETE FROM human_review_comments WHERE merge_request_id = ?`).run(mergeRequestId);
  db.prepare(`DELETE FROM merge_requests WHERE id = ?`).run(mergeRequestId);
}

export function deleteCorrection(db: DatabaseSync, id: number): void {
  db.prepare(`DELETE FROM corrections WHERE id = ?`).run(id);
}

/** Full replace, not a partial patch — the edit form always submits every field, and a
 * correction's whole point is its reason text, so there's no meaningful "partial" edit. */
export function updateCorrection(
  db: DatabaseSync,
  id: number,
  patch: { category: string | null; correctedScore: number; reason: string; correctedNote: string | null },
): void {
  db.prepare(`UPDATE corrections SET category = ?, corrected_score = ?, reason = ?, corrected_note = ? WHERE id = ?`).run(
    patch.category,
    patch.correctedScore,
    patch.reason,
    patch.correctedNote,
    id,
  );
}
