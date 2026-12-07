import type { DatabaseSync } from "node:sqlite";
import type { ZoneLevel, ZoneReport } from "../../src/zones/zones.js";
import { SeverityPenaltiesSchema } from "../../src/rubric/schema.js";
import { computeFinalScore } from "../../src/scoring/engine.js";
import { bareHost } from "../paths.js";
import type { CategoryResult, SeverityPenalties } from "../../src/scoring/types.js";

// ponytail: rubric defaults, not the repo's .pr-score rubric (not stored locally); the vote UI lets you override the score.
const DEFAULT_PENALTIES: SeverityPenalties = SeverityPenaltiesSchema.parse({});

export interface MergeRequestRow {
  id: number;
  mined_discussions_at: string | null;
}

/** Returns the Yolont project id (projects.id) — use it for every DB call; `project.id` is the
 * forge's id, only for API calls. Same forge id on two hosts = two projects. */
export function upsertProject(db: DatabaseSync, project: { host: string; id: number | string; pathWithNamespace: string; name: string }): number {
  const row = db
    .prepare(
      `INSERT INTO projects (forge_host, forge_project_id, path_with_namespace, name) VALUES (?, ?, ?, ?)
       ON CONFLICT(forge_host, forge_project_id) DO UPDATE SET path_with_namespace = excluded.path_with_namespace, name = excluded.name
       RETURNING id`,
    )
    .get(bareHost(project.host), String(project.id), project.pathWithNamespace, project.name) as unknown as { id: number };
  return row.id;
}

export function findProjectId(db: DatabaseSync, host: string, forgeProjectId: number | string): number | undefined {
  const row = db.prepare(`SELECT id FROM projects WHERE forge_host = ? AND forge_project_id = ?`).get(bareHost(host), String(forgeProjectId)) as
    | { id: number }
    | undefined;
  return row?.id;
}

/** Pre-Yolont rows have no host; they all came from one GitLab, so claim them for it. Idempotent. */
export function stampLegacyProjectHost(db: DatabaseSync, host: string): number {
  const changes = Number(db.prepare(`UPDATE projects SET forge_host = ? WHERE forge_host IS NULL`).run(bareHost(host)).changes);
  backfillInsightHosts(db);
  return changes;
}

/**
 * A person is (git host, username): `alice` on GitHub and `alice` on a company GitLab are two
 * people, and one's memory must never reach the other's reviews.
 */
export interface AuthorKey {
  host: string;
  username: string;
}

/**
 * Gives every insight the host it belongs to. Idempotent (only fills NULLs), so it's run on
 * every DB open and again right after legacy projects get their host: from its project, else
 * from its evidence MRs when they agree on one host, else — on a single-host DB — that host.
 * Whatever is still NULL is ambiguous and stays out of review prompts.
 */
export function backfillInsightHosts(db: DatabaseSync): void {
  db.exec(`UPDATE insights SET host = (SELECT forge_host FROM projects WHERE id = insights.project_id)
           WHERE host IS NULL AND project_id IS NOT NULL`);
  db.exec(`UPDATE insights SET host = (
             SELECT MIN(p.forge_host) FROM json_each(insights.evidence_mr_ids_json) j
             JOIN merge_requests mr ON mr.id = j.value JOIN projects p ON p.id = mr.project_id)
           WHERE host IS NULL AND (
             SELECT COUNT(DISTINCT p.forge_host) = 1 AND COUNT(*) = COUNT(p.forge_host) FROM json_each(insights.evidence_mr_ids_json) j
             JOIN merge_requests mr ON mr.id = j.value JOIN projects p ON p.id = mr.project_id)`);
  db.exec(`UPDATE insights SET host = (SELECT forge_host FROM projects LIMIT 1)
           WHERE host IS NULL
             AND (SELECT COUNT(DISTINCT forge_host) FROM projects) = 1
             AND NOT EXISTS (SELECT 1 FROM projects WHERE forge_host IS NULL)`);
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

export function getMergeRequestByProjectAndIid(db: DatabaseSync, projectId: number, mrIid: number): MergeRequestRow | undefined {
  return db
    .prepare(`SELECT id, mined_discussions_at FROM merge_requests WHERE project_id = ? AND mr_iid = ?`)
    .get(projectId, mrIid) as unknown as MergeRequestRow | undefined;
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

/**
 * A human comment fetched from the forge, by note id: new, edited (body updated), or already here.
 * A row mined before note ids were kept (same author, time and text) gets its id instead of a twin.
 */
export function upsertHumanComment(
  db: DatabaseSync,
  c: { mergeRequestId: number; noteId: number; authorUsername: string; body: string; file?: string; line?: number; createdAt: string },
): "new" | "updated" | null {
  const prev = db.prepare(`SELECT id, body FROM human_review_comments WHERE merge_request_id = ? AND note_id = ?`).get(c.mergeRequestId, c.noteId) as { id: number; body: string } | undefined;
  if (prev) {
    if (prev.body === c.body) return null;
    db.prepare(`UPDATE human_review_comments SET body = ? WHERE id = ?`).run(c.body, prev.id);
    return "updated";
  }
  const legacy = db
    .prepare(`SELECT id FROM human_review_comments WHERE merge_request_id = ? AND note_id IS NULL AND author_username = ? AND created_at = ? AND body = ?`)
    .get(c.mergeRequestId, c.authorUsername, c.createdAt, c.body) as { id: number } | undefined;
  if (legacy) {
    db.prepare(`UPDATE human_review_comments SET note_id = ? WHERE id = ?`).run(c.noteId, legacy.id);
    return null;
  }
  db.prepare(
    `INSERT INTO human_review_comments (merge_request_id, author_username, body, file, line, created_at, note_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(c.mergeRequestId, c.authorUsername, c.body, c.file ?? null, c.line ?? null, c.createdAt, c.noteId);
  return "new";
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
    volumeFactor?: number;
    /** Machine scores + rubric weights before any human correction — what refreshScores
     * rebuilds the total from. Without it a past review can't be recomputed. */
    base: ScoreBase;
    /** src/changeType.ts; null = not classified. */
    changeType?: string | null;
    /** Findings verification dropped, with reasons (PRD 03). Kept locally, not synced. */
    rejected?: RejectedFinding[];
  },
): void {
  db.prepare(
    `INSERT INTO scores (merge_request_id, scored_at, final_score, category_scores_json, findings_json, source, model_used, volume_factor, base_json, change_type, rejected_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(merge_request_id, source) DO UPDATE SET
       -- Re-reviewing makes the row yours again: a teammate's imported row must not keep
       -- their uid/origin, or your newer review would never be shared and their file would
       -- overwrite it on the next import. Your own row keeps its uid (its file is rewritten).
       uid = CASE WHEN origin IS NULL THEN uid ELSE NULL END,
       origin = NULL,
       scored_at = excluded.scored_at,
       final_score = excluded.final_score,
       category_scores_json = excluded.category_scores_json,
       findings_json = excluded.findings_json,
       model_used = excluded.model_used,
       volume_factor = excluded.volume_factor,
       base_json = excluded.base_json,
       change_type = excluded.change_type,
       rejected_json = excluded.rejected_json`,
  ).run(
    s.mergeRequestId,
    s.scoredAt,
    s.finalScore,
    JSON.stringify(s.categoryScores),
    JSON.stringify(s.findings),
    s.source,
    s.modelUsed ?? null,
    s.volumeFactor ?? 1,
    JSON.stringify(s.base),
    s.changeType ?? null,
    s.rejected?.length ? JSON.stringify(s.rejected) : null,
  );
  upsertFindingsForScore(db, s.mergeRequestId, s.findings as Parameters<typeof upsertFindingsForScore>[2]);
  refreshScores(db, s.mergeRequestId);
}

export interface RejectedFinding {
  category: string;
  severity: string;
  file?: string;
  line?: number;
  issue: string;
  reasons: string[];
}

export type ScoreBase = Pick<CategoryResult, "name" | "score" | "weight" | "available">[];

/**
 * Re-derives final_score + category_scores_json for every score row of an MR from its
 * machine base plus the corrections made since that row was scored (latest per category
 * wins; a category-less correction overrides the total). Same computeFinalScore the
 * review used, so TUI, panel edits and finding votes all agree. Called after every
 * score/correction write. Corrections older than the score belong to a previous review
 * of this MR and are ignored. Rows from before base_json existed are left as stored.
 */
export function refreshScores(db: DatabaseSync, mergeRequestId: number): void {
  const rows = db
    .prepare(`SELECT id, scored_at, base_json FROM scores WHERE merge_request_id = ? AND base_json IS NOT NULL`)
    .all(mergeRequestId) as unknown as { id: number; scored_at: string; base_json: string }[];
  const update = db.prepare(`UPDATE scores SET final_score = ?, category_scores_json = ? WHERE id = ?`);
  for (const row of rows) {
    const r = scoreFromBase(JSON.parse(row.base_json) as ScoreBase, correctionsSince(db, mergeRequestId, row.scored_at));
    update.run(r.finalScore, JSON.stringify(r.categoryScores), row.id);
  }
}

type BaseCorrection = { category: string | null; corrected_score: number };

function correctionsSince(db: DatabaseSync, mergeRequestId: number, scoredAt: string): BaseCorrection[] {
  return db
    .prepare(`SELECT category, corrected_score FROM corrections WHERE merge_request_id = ? AND created_at >= ? ORDER BY created_at, id`)
    .all(mergeRequestId, scoredAt) as unknown as BaseCorrection[];
}

/** The one place a total is derived: machine base + latest correction per category (+ optional new weights). */
export function scoreFromBase(base: ScoreBase, corrections: BaseCorrection[], weights?: Record<string, number>): { finalScore: number; categoryScores: Record<string, number>; overridden: boolean } {
  const latest = new Map(corrections.map((c) => [c.category, c.corrected_score]));
  const categories = base.map((c) => ({ ...c, weight: weights?.[c.name] ?? c.weight, score: latest.get(c.name) ?? c.score, findings: [] }));
  const { finalScore } = computeFinalScore(categories, 0);
  const override = latest.get(null);
  return { finalScore: override ?? finalScore, categoryScores: Object.fromEntries(categories.filter((c) => c.available || latest.has(c.name)).map((c) => [c.name, c.score])), overridden: override !== undefined };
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
  /** A total-score correction pins the result; weights can't move it. */
  overridden: boolean;
}

/**
 * "Last N reviews with these weights": same scoreFromBase as refreshScores, so replay and the
 * stored totals agree. Rows without a base snapshot (pre-Phase 0) can't be replayed and are skipped.
 */
export function replayScores(
  db: DatabaseSync,
  projectId: number,
  weights: Record<string, number>,
  threshold: number,
  limit = 20,
  /** Threshold the stored scores were judged by (the saved rubric's) — so moving only the slider shows flips. */
  oldThreshold = threshold,
): { rows: ReplayRow[]; skipped: number } {
  const all = db
    .prepare(
      `SELECT s.merge_request_id, s.scored_at, s.final_score, s.base_json, m.mr_iid, m.title
       FROM scores s JOIN merge_requests m ON m.id = s.merge_request_id
       WHERE m.project_id = ? ORDER BY s.scored_at DESC LIMIT ?`,
    )
    .all(projectId, limit) as unknown as { merge_request_id: number; scored_at: string; final_score: number; base_json: string | null; mr_iid: number; title: string | null }[];
  const rows: ReplayRow[] = [];
  for (const r of all) {
    if (!r.base_json) continue;
    const next = scoreFromBase(JSON.parse(r.base_json) as ScoreBase, correctionsSince(db, r.merge_request_id, r.scored_at), weights);
    rows.push({
      mergeRequestId: r.merge_request_id,
      mrIid: r.mr_iid,
      title: r.title,
      scoredAt: r.scored_at,
      oldScore: r.final_score,
      newScore: next.finalScore,
      oldPass: r.final_score >= oldThreshold,
      newPass: next.finalScore >= threshold,
      overridden: next.overridden,
    });
  }
  return { rows, skipped: all.length - rows.length };
}

/** Gives each finding a stable row/id — see `findings` table comment in schema.sql for the
 * dedupe rationale. `ON CONFLICT DO NOTHING` means a finding that reappears across a
 * re-review keeps its original id, so votes/tags on it survive a rescore. */
export function upsertFindingsForScore(
  db: DatabaseSync,
  mergeRequestId: number,
  findings: { category?: string; severity: string; issue: string; file?: string; line?: number; tier?: string }[],
): void {
  // On conflict only the tier moves: the row (and its id, votes, tags) stays.
  const insert = db.prepare(
    `INSERT INTO findings (merge_request_id, category, severity, issue, file, line, tier)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (merge_request_id, file, line, issue) DO UPDATE SET tier = excluded.tier`,
  );
  for (const f of findings) {
    insert.run(mergeRequestId, f.category ?? null, f.severity, f.issue, f.file ?? null, f.line ?? null, f.tier === "important" || f.tier === "nit" ? f.tier : null); // tier can come from a teammate's file
  }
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
): number {
  const row = db
    .prepare(
      `INSERT INTO corrections (merge_request_id, category, original_score, corrected_score, reason, corrected_note)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(c.mergeRequestId, c.category, c.originalScore, c.correctedScore, c.reason, c.correctedNote ?? null) as unknown as {
    id: number;
  };
  refreshScores(db, c.mergeRequestId);
  return row.id;
}

export function insertInsight(
  db: DatabaseSync,
  i: {
    authorUsername: string | null;
    /** The git host this insight belongs to; NULL only for legacy rows nobody could place. */
    host: string | null;
    projectId: number | null;
    category: string | null;
    insightText: string;
    evidenceMrIds: number[];
  },
): number {
  const row = db
    .prepare(
      `INSERT INTO insights (author_username, host, project_id, category, insight_text, evidence_mr_ids_json)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(i.authorUsername, i.host, i.projectId, i.category, i.insightText, JSON.stringify(i.evidenceMrIds)) as unknown as { id: number };
  return row.id;
}

export function insertFindingDiscussion(
  db: DatabaseSync,
  d: {
    mergeRequestId: number;
    discussionId: string;
    category: string;
    severity: string;
    issue: string;
    file?: string;
    line?: number;
    postedNoteId: number;
  },
): void {
  db.prepare(
    `INSERT INTO finding_discussions (merge_request_id, discussion_id, category, severity, issue, file, line, posted_note_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(merge_request_id, file, line, issue) DO NOTHING`,
  ).run(d.mergeRequestId, d.discussionId, d.category, d.severity, d.issue, d.file ?? null, d.line ?? null, d.postedNoteId);
}

export interface FindingRow {
  id: number;
  merge_request_id: number;
  category: string | null;
  severity: string;
  issue: string;
  file: string | null;
  line: number | null;
  tier: string | null;
  vote: "up" | "down" | null;
  note: string | null;
  tags: string[];
  replies: ThreadNote[];
  nearby: ThreadNote[];
  /** Posted as its own GitLab thread, so votes/tags can be synced back to it. */
  has_thread: boolean;
  /** Posted from this machine: votes/tags may be posted on it (an imported thread is read-only). */
  own_thread: boolean;
  /** Our decision reply currently exists on that thread. */
  posted: boolean;
  sync_error: string | null;
}

export interface ThreadNote {
  author_username: string;
  body: string;
  created_at: string;
}

const NEARBY_LINES = 5;

/** A finding's discussion: `replies` are exact (notes on the finding's own GitLab thread,
 * joined via finding_discussions' shared dedupe key); `nearby` are mined human comments on
 * the same file within NEARBY_LINES — fuzzy, since backfill flattens threads and file/line
 * is the only link left. */
export function getFindingThread(
  db: DatabaseSync,
  f: { merge_request_id: number; file: string | null; line: number | null; issue: string },
): { replies: ThreadNote[]; nearby: ThreadNote[] } {
  const replies = db
    .prepare(
      `SELECT fr.author_username, fr.body, fr.created_at
       FROM finding_responses fr
       JOIN finding_discussions fd ON fd.id = fr.finding_discussion_id
       WHERE fd.merge_request_id = ? AND fd.file IS ? AND fd.line IS ? AND fd.issue = ?
       ORDER BY fr.created_at ASC`,
    )
    .all(f.merge_request_id, f.file, f.line, f.issue) as unknown as ThreadNote[];
  if (!f.file) return { replies, nearby: [] };

  const replyBodies = new Set(replies.map((r) => r.body));
  const nearby = (
    db
      .prepare(
        `SELECT author_username, body, created_at FROM human_review_comments
         WHERE merge_request_id = ? AND file = ? AND (? IS NULL OR ABS(line - ?) <= ?)
         ORDER BY created_at ASC`,
      )
      .all(f.merge_request_id, f.file, f.line, f.line, NEARBY_LINES) as unknown as ThreadNote[]
  ).filter((c) => !replyBodies.has(c.body)); // a later backfill also mines our own threads' replies
  return { replies, nearby };
}

/** Findings for one MR, each with its vote (if any), tags and thread — backs the review-detail page. */
export function listFindingsForMr(db: DatabaseSync, mergeRequestId: number): FindingRow[] {
  const rows = db
    .prepare(
      `SELECT f.*, fv.vote AS vote, fv.note AS note, fd.id IS NOT NULL AS has_thread, fd.id IS NOT NULL AND fd.origin IS NULL AS own_thread, fd.decision_note_id IS NOT NULL AS posted, fd.decision_sync_error AS sync_error,
              (SELECT GROUP_CONCAT(ft.tag) FROM finding_tags ft WHERE ft.finding_id = f.id) AS tags_concat
       FROM findings f
       LEFT JOIN finding_votes fv ON fv.finding_id = f.id
       LEFT JOIN finding_discussions fd
         ON fd.merge_request_id = f.merge_request_id AND fd.file IS f.file AND fd.line IS f.line AND fd.issue = f.issue
       WHERE f.merge_request_id = ?
       ORDER BY f.id ASC`,
    )
    .all(mergeRequestId) as unknown as (Omit<FindingRow, "tags" | "replies" | "nearby" | "has_thread" | "own_thread" | "posted"> & {
    tags_concat: string | null;
    has_thread: number;
    own_thread: number;
    posted: number;
  })[];
  return rows.map(({ tags_concat, has_thread, own_thread, posted, ...f }) => ({
    ...f,
    has_thread: has_thread === 1,
    own_thread: own_thread === 1,
    posted: posted === 1,
    tags: tags_concat ? tags_concat.split(",") : [],
    ...getFindingThread(db, f),
  }));
}

export interface FindingContext {
  id: number;
  merge_request_id: number;
  category: string | null;
  severity: string;
  issue: string;
  file: string | null;
  line: number | null;
  author_username: string;
  project_id: number;
  original_score: number;
  volume_factor: number;
}

/** Finding + its MR + latest score's category/final score — used to default a vote-driven
 * correction's `original_score` without the caller needing to know the scoring shape. */
export function getFindingContext(db: DatabaseSync, findingId: number): FindingContext | undefined {
  const finding = db.prepare(`SELECT * FROM findings WHERE id = ?`).get(findingId) as unknown as
    | { id: number; merge_request_id: number; category: string | null; severity: string; issue: string; file: string | null; line: number | null }
    | undefined;
  if (!finding) return undefined;

  const mr = db.prepare(`SELECT author_username, project_id FROM merge_requests WHERE id = ?`).get(finding.merge_request_id) as unknown as
    | { author_username: string; project_id: number }
    | undefined;
  if (!mr) return undefined;

  const score = db
    .prepare(`SELECT category_scores_json, final_score, volume_factor FROM scores WHERE merge_request_id = ? ORDER BY scored_at DESC LIMIT 1`)
    .get(finding.merge_request_id) as unknown as { category_scores_json: string; final_score: number; volume_factor: number } | undefined;

  let originalScore = score?.final_score ?? 0;
  if (score && finding.category) {
    const categoryScores = JSON.parse(score.category_scores_json) as Record<string, number>;
    if (finding.category in categoryScores) originalScore = categoryScores[finding.category] ?? originalScore;
  }

  return {
    id: finding.id,
    merge_request_id: finding.merge_request_id,
    category: finding.category,
    severity: finding.severity,
    issue: finding.issue,
    file: finding.file,
    line: finding.line,
    author_username: mr.author_username,
    project_id: mr.project_id,
    original_score: originalScore,
    volume_factor: score?.volume_factor ?? 1,
  };
}

/** One active vote per finding — re-voting deletes the old vote and its linked
 * correction/insight first, so re-voting never double-counts a score adjustment. */
export function upsertFindingVote(
  db: DatabaseSync,
  findingId: number,
  v: { vote: "up" | "down"; note: string; adjustScore: boolean; category?: string | null; correctedScore?: number },
): void {
  deleteFindingVote(db, findingId);

  const ctx = getFindingContext(db, findingId);
  if (!ctx) throw new Error(`finding ${findingId} not found`);

  // A 👎 means false positive: with no explicit score, give back the finding's size-scaled severity penalty.
  let correctedScore = v.correctedScore;
  if (correctedScore == null && v.vote === "down") {
    const penalty = (DEFAULT_PENALTIES[ctx.severity as keyof SeverityPenalties] ?? 0) * ctx.volume_factor;
    correctedScore = Math.min(100, Math.round(ctx.original_score + penalty));
  }

  let correctionId: number | null = null;
  if (v.adjustScore) {
    const category = v.category ?? ctx.category;
    correctionId = insertCorrection(db, {
      mergeRequestId: ctx.merge_request_id,
      category: category ?? null,
      originalScore: ctx.original_score,
      correctedScore: correctedScore ?? ctx.original_score,
      reason: v.note,
    });
  }

  // The vote judges the finding, not the contributor's reaction — the reply is quoted so memory
  // learns *why*. 👍 is about this author's code (author-scoped); 👎 is reviewer calibration for
  // the whole project (author NULL), since a false positive says nothing about the author.
  const { replies } = getFindingThread(db, ctx);
  const lastReply = replies.at(-1);
  const replyText = lastReply ? ` Contributor ${lastReply.author_username} replied: "${lastReply.body.slice(0, 300)}".` : "";
  const insightText =
    v.vote === "up"
      ? `Confirmed issue in ${ctx.author_username}'s code: ${ctx.issue}.${replyText} Maintainer: ${v.note}`
      : `False positive — do not flag: ${ctx.issue}.${replyText} Maintainer agrees with contributor: ${v.note}`;
  const { forge_host } = db.prepare(`SELECT forge_host FROM projects WHERE id = ?`).get(ctx.project_id) as { forge_host: string | null };
  const insightId = insertInsight(db, {
    authorUsername: v.vote === "up" ? ctx.author_username : null,
    host: forge_host,
    projectId: ctx.project_id,
    category: ctx.category,
    insightText,
    evidenceMrIds: [ctx.merge_request_id],
  });

  db.prepare(
    `INSERT INTO finding_votes (finding_id, vote, note, correction_id, insight_id) VALUES (?, ?, ?, ?, ?)`,
  ).run(findingId, v.vote, v.note, correctionId, insightId);
}

/** Undo: removes the vote and any correction/insight it created. */
export function deleteFindingVote(db: DatabaseSync, findingId: number): void {
  const existing = db.prepare(`SELECT correction_id, insight_id FROM finding_votes WHERE finding_id = ?`).get(findingId) as unknown as
    | { correction_id: number | null; insight_id: number | null }
    | undefined;
  if (!existing) return;

  db.prepare(`DELETE FROM finding_votes WHERE finding_id = ?`).run(findingId);
  if (existing.correction_id != null) deleteCorrection(db, existing.correction_id);
  if (existing.insight_id != null) db.prepare(`DELETE FROM insights WHERE id = ?`).run(existing.insight_id);
}

export function addFindingTag(db: DatabaseSync, findingId: number, tag: string): void {
  db.prepare(`INSERT INTO finding_tags (finding_id, tag) VALUES (?, ?) ON CONFLICT (finding_id, tag) DO NOTHING`).run(findingId, tag);
}

export function removeFindingTag(db: DatabaseSync, findingId: number, tag: string): void {
  db.prepare(`DELETE FROM finding_tags WHERE finding_id = ? AND tag = ?`).run(findingId, tag);
}

export interface QueryFindingRow {
  id: number;
  merge_request_id: number;
  mr_iid: number;
  project_id: number;
  project_path: string | null;
  author_username: string;
  category: string | null;
  severity: string;
  issue: string;
  file: string | null;
  line: number | null;
  tier: string | null;
  vote: "up" | "down" | null;
  note: string | null;
  tags: string[];
  replies: ThreadNote[];
  nearby: ThreadNote[];
}

/** Cross-project/author/tag finding browser — filters combine with AND; any unset filter
 * matches everything. */
export function queryFindings(
  db: DatabaseSync,
  filter: { projectId?: number; author?: AuthorKey; tag?: string },
): QueryFindingRow[] {
  const rows = db
    .prepare(
      `SELECT f.id, f.merge_request_id, mr.mr_iid, mr.project_id, p.path_with_namespace AS project_path, mr.author_username,
              f.category, f.severity, f.issue, f.file, f.line, f.tier, fv.vote AS vote, fv.note AS note,
              (SELECT GROUP_CONCAT(ft.tag) FROM finding_tags ft WHERE ft.finding_id = f.id) AS tags_concat
       FROM findings f
       JOIN merge_requests mr ON mr.id = f.merge_request_id
       LEFT JOIN projects p ON p.id = mr.project_id
       LEFT JOIN finding_votes fv ON fv.finding_id = f.id
       WHERE (? IS NULL OR mr.project_id = ?)
         AND (? IS NULL OR (mr.author_username = ? AND p.forge_host = ?))
         AND (? IS NULL OR EXISTS (SELECT 1 FROM finding_tags ft WHERE ft.finding_id = f.id AND ft.tag = ?))
       ORDER BY f.created_at DESC`,
    )
    .all(
      filter.projectId ?? null,
      filter.projectId ?? null,
      filter.author?.username ?? null,
      filter.author?.username ?? null,
      filter.author?.host ?? null,
      filter.tag ?? null,
      filter.tag ?? null,
    ) as unknown as (Omit<QueryFindingRow, "tags" | "replies" | "nearby"> & { tags_concat: string | null })[];
  // ponytail: 2 queries per finding for the thread; fine for a local SQLite DB, fold into one JOIN if this page gets slow.
  return rows.map(({ tags_concat, ...f }) => ({ ...f, tags: tags_concat ? tags_concat.split(",") : [], ...getFindingThread(db, f) }));
}

export interface FindingDiscussionRow {
  id: number;
  merge_request_id: number;
  discussion_id: string;
  category: string;
  severity: string;
  issue: string;
  file: string | null;
  line: number | null;
  posted_note_id: number;
  decision_note_id: number | null;
  created_at: string;
}

export function listFindingDiscussionsForMr(db: DatabaseSync, mergeRequestId: number): FindingDiscussionRow[] {
  return db
    .prepare(`SELECT * FROM finding_discussions WHERE merge_request_id = ? ORDER BY created_at ASC`)
    .all(mergeRequestId) as unknown as FindingDiscussionRow[];
}

/** Stores a reply on a finding thread. An edited reply (same note, new text) is updated. */
export function insertFindingResponse(
  db: DatabaseSync,
  r: { findingDiscussionId: number; noteId: number; authorUsername: string; body: string; createdAt: string },
): "new" | "updated" | null {
  const prev = db.prepare(`SELECT body FROM finding_responses WHERE note_id = ?`).get(r.noteId) as { body: string } | undefined;
  if (prev) {
    if (prev.body === r.body) return null;
    db.prepare(`UPDATE finding_responses SET body = ? WHERE note_id = ?`).run(r.body, r.noteId);
    return "updated";
  }
  db.prepare(
    `INSERT INTO finding_responses (finding_discussion_id, note_id, author_username, body, created_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(r.findingDiscussionId, r.noteId, r.authorUsername, r.body, r.createdAt);
  return "new";
}

export interface FindingResponseRow {
  id: number;
  finding_discussion_id: number;
  note_id: number;
  author_username: string;
  body: string;
  created_at: string;
  category: string;
  severity: string;
  issue: string;
  file: string | null;
  line: number | null;
  merge_request_id: number;
  mr_iid: number;
  project_id: number;
}

export function listAuthorFindingResponses(
  db: DatabaseSync,
  author: AuthorKey,
  limit = 20,
  projectId?: number,
): FindingResponseRow[] {
  return db
    .prepare(
      `SELECT fr.*, fd.category, fd.severity, fd.issue, fd.file, fd.line, fd.merge_request_id, mr.mr_iid, mr.project_id
       FROM finding_responses fr
       JOIN finding_discussions fd ON fd.id = fr.finding_discussion_id
       JOIN merge_requests mr ON mr.id = fd.merge_request_id
       JOIN projects p ON p.id = mr.project_id
       -- the contributor's own replies: what the MR author said back is what memory learns from
       WHERE mr.author_username = ? AND fr.author_username = mr.author_username AND p.forge_host = ? AND (? IS NULL OR mr.project_id = ?)
       ORDER BY fr.created_at DESC
       LIMIT ?`,
    )
    .all(author.username, author.host, projectId ?? null, projectId ?? null, limit) as unknown as FindingResponseRow[];
}

/** Everyone with an MR in the DB, per host. Projects not yet given a host (pre-Yolont, before
 * the legacy stamp) are left out until they have one. */
/** `projectIds`: only authors with MRs in these projects (the panel's source filter). */
export function listAuthors(db: DatabaseSync, projectIds?: number[]): AuthorKey[] {
  const ids = projectIds ? JSON.stringify(projectIds) : null;
  return db
    .prepare(
      `SELECT DISTINCT p.forge_host AS host, mr.author_username AS username
       FROM merge_requests mr JOIN projects p ON p.id = mr.project_id
       WHERE p.forge_host IS NOT NULL AND (? IS NULL OR p.id IN (SELECT value FROM json_each(?)))
       ORDER BY username, host`,
    )
    .all(ids, ids) as unknown as AuthorKey[];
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
  rejected_json?: string | null;
  mr_iid: number;
  project_id: number;
}

/** Latest score per MR for this author, oldest first — what trend.ts regresses over. */
export function listAuthorScores(db: DatabaseSync, author: AuthorKey): ScoreRow[] {
  return db
    .prepare(
      `SELECT s.*, mr.mr_iid, mr.project_id FROM scores s
       JOIN merge_requests mr ON mr.id = s.merge_request_id
       JOIN projects p ON p.id = mr.project_id
       WHERE mr.author_username = ? AND p.forge_host = ?
       ORDER BY s.scored_at ASC`,
    )
    .all(author.username, author.host) as unknown as ScoreRow[];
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
  /** Team data source it was imported from; null = made here. */
  origin: string | null;
}

export function listAuthorCorrections(
  db: DatabaseSync,
  author: AuthorKey,
  limit = 20,
  projectId?: number,
): CorrectionRow[] {
  return db
    .prepare(
      `SELECT c.*, mr.mr_iid, mr.project_id, p.path_with_namespace AS project_path FROM corrections c
       JOIN merge_requests mr ON mr.id = c.merge_request_id
       JOIN projects p ON p.id = mr.project_id
       WHERE mr.author_username = ? AND p.forge_host = ? AND (? IS NULL OR mr.project_id = ?)
       ORDER BY c.created_at DESC
       LIMIT ?`,
    )
    .all(author.username, author.host, projectId ?? null, projectId ?? null, limit) as unknown as CorrectionRow[];
}

export interface CommentRow {
  id: number;
  merge_request_id: number;
  author_username: string;
  body: string;
  file: string | null;
  line: number | null;
  created_at: string;
  note_id?: number | null;
  insight_id?: number | null;
}

export function listAuthorComments(db: DatabaseSync, author: AuthorKey): CommentRow[] {
  return db
    .prepare(
      `SELECT hrc.* FROM human_review_comments hrc
       JOIN merge_requests mr ON mr.id = hrc.merge_request_id
       JOIN projects p ON p.id = mr.project_id
       WHERE mr.author_username = ? AND p.forge_host = ?
       ORDER BY hrc.created_at DESC`,
    )
    .all(author.username, author.host) as unknown as CommentRow[];
}

/** Comment volume per author — the zero-LLM-cost effort signal available right after a plain backfill. */
export function commentVolumeByAuthor(db: DatabaseSync, projectIds?: number[]): { host: string | null; author_username: string; comment_count: number; mr_count: number }[] {
  const ids = projectIds ? JSON.stringify(projectIds) : null;
  return db
    .prepare(
      `SELECT p.forge_host AS host, mr.author_username, COUNT(hrc.id) AS comment_count, COUNT(DISTINCT mr.id) AS mr_count
       FROM merge_requests mr
       JOIN projects p ON p.id = mr.project_id
       LEFT JOIN human_review_comments hrc ON hrc.merge_request_id = mr.id
       WHERE ? IS NULL OR p.id IN (SELECT value FROM json_each(?))
       GROUP BY p.forge_host, mr.author_username
       ORDER BY comment_count DESC`,
    )
    .all(ids, ids) as unknown as { host: string | null; author_username: string; comment_count: number; mr_count: number }[];
}

export interface InsightRow {
  id: number;
  author_username: string | null;
  host: string | null;
  project_id: number | null;
  project_path: string | null;
  category: string | null;
  insight_text: string;
  evidence_mr_ids_json: string;
  created_at: string;
  /** Team data source it was imported from; null = made here. */
  origin: string | null;
}

/**
 * Unset filters match everything. `username`/`projectId` also take rows marked for every
 * author / every project (NULL). `host` is strict: an insight from another git host — or one
 * whose host is unknown — never comes back, so memory can't cross hosts. Pass it whenever the
 * result feeds a review.
 */
export function listInsights(db: DatabaseSync, filter: { host?: string; username?: string; projectId?: number } = {}): InsightRow[] {
  const { host = null, username = null, projectId = null } = filter;
  return db
    .prepare(
      `SELECT i.*, p.path_with_namespace AS project_path FROM insights i
       LEFT JOIN projects p ON p.id = i.project_id
       WHERE (? IS NULL OR i.host = ?)
         AND (? IS NULL OR i.author_username = ? OR i.author_username IS NULL)
         AND (? IS NULL OR i.project_id = ? OR i.project_id IS NULL)
       ORDER BY i.created_at DESC`,
    )
    .all(host, host, username, username, projectId, projectId) as unknown as InsightRow[];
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
  change_type: string | null;
  correction_count: number;
}

/** One row per (merge_request, source) score — a backfilled baseline and a live re-review
 * of the same MR are two distinct entries in this history, not a duplicate. */
export function listReviews(db: DatabaseSync): ReviewSummaryRow[] {
  return db
    .prepare(
      `SELECT s.id AS score_id, mr.id AS merge_request_id, mr.project_id, p.path_with_namespace AS project_path,
              mr.mr_iid, mr.author_username, mr.title, s.source, s.final_score, s.scored_at, s.change_type,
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
    .prepare(`SELECT * FROM human_review_comments WHERE merge_request_id = ? ORDER BY created_at ASC`)
    .all(mergeRequestId) as unknown as CommentRow[];
}

export function deleteScore(db: DatabaseSync, scoreId: number): void {
  db.prepare(`DELETE FROM scores WHERE id = ?`).run(scoreId);
}

/** Wipes a review end to end — scores, corrections, findings (+ their votes/tags), mined
 * comments/discussions, and the MR row itself. Use for a review that shouldn't have been
 * recorded at all; to just stop one bad score from skewing history/memory, delete the
 * score (or correction) alone.
 *
 * Deletion order matters — foreign_keys is ON, so children go before their parents:
 * finding_votes/finding_tags before findings, finding_responses before finding_discussions. */
export function deleteMergeRequest(db: DatabaseSync, mergeRequestId: number): void {
  db.prepare(
    `DELETE FROM finding_votes WHERE finding_id IN (SELECT id FROM findings WHERE merge_request_id = ?)`,
  ).run(mergeRequestId);
  db.prepare(
    `DELETE FROM finding_tags WHERE finding_id IN (SELECT id FROM findings WHERE merge_request_id = ?)`,
  ).run(mergeRequestId);
  db.prepare(`DELETE FROM findings WHERE merge_request_id = ?`).run(mergeRequestId);
  db.prepare(
    `DELETE FROM finding_responses WHERE finding_discussion_id IN (SELECT id FROM finding_discussions WHERE merge_request_id = ?)`,
  ).run(mergeRequestId);
  db.prepare(`DELETE FROM finding_discussions WHERE merge_request_id = ?`).run(mergeRequestId);
  db.prepare(`DELETE FROM corrections WHERE merge_request_id = ?`).run(mergeRequestId);
  db.prepare(`DELETE FROM scores WHERE merge_request_id = ?`).run(mergeRequestId);
  db.prepare(`DELETE FROM human_review_comments WHERE merge_request_id = ?`).run(mergeRequestId);
  db.prepare(`DELETE FROM zone_hits WHERE merge_request_id = ?`).run(mergeRequestId);
  db.prepare(`DELETE FROM merge_requests WHERE id = ?`).run(mergeRequestId);
}

export function deleteCorrection(db: DatabaseSync, id: number): void {
  const row = db.prepare(`DELETE FROM corrections WHERE id = ? RETURNING merge_request_id`).get(id) as unknown as { merge_request_id: number } | undefined;
  if (row) refreshScores(db, row.merge_request_id);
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
  const row = db.prepare(`SELECT merge_request_id FROM corrections WHERE id = ?`).get(id) as unknown as { merge_request_id: number } | undefined;
  if (row) refreshScores(db, row.merge_request_id);
}

// ---- Performance zones ----

export interface ZoneHitRow {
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

export interface ProjectZoneHitRow extends ZoneHitRow {
  mr_iid: number;
  title: string;
  author_username: string;
}

type RawZoneHit<T extends ZoneHitRow> = Omit<T, "files"> & { files_json: string };
const parseZoneHit = <T extends ZoneHitRow>({ files_json, ...row }: RawZoneHit<T>): T => ({ ...row, files: JSON.parse(files_json) }) as unknown as T;

/** Re-review overwrites what the machine said (a run with no verdict — LLM failed, or a
 * zones-only backfill — keeps the old one); the human vote survives. Zones this MR no
 * longer touches (files moved after a push) are dropped unless someone voted on them. */
export function upsertZoneHits(db: DatabaseSync, mergeRequestId: number, report: ZoneReport): void {
  const touched = report.hits.map((h) => h.zone.id);
  db.prepare(
    `DELETE FROM zone_hits WHERE merge_request_id = ? AND vote IS NULL AND zone_id NOT IN (SELECT value FROM json_each(?))`,
  ).run(mergeRequestId, JSON.stringify(touched));
  const stmt = db.prepare(
    `INSERT INTO zone_hits (merge_request_id, zone_id, level, files_json, impact, verdict)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (merge_request_id, zone_id) DO UPDATE SET
       level = excluded.level, files_json = excluded.files_json,
       impact = COALESCE(excluded.impact, impact), verdict = COALESCE(excluded.verdict, verdict)`,
  );
  for (const { zone, files } of report.hits) {
    const verdict = report.verdicts.find((v) => v.zone_id === zone.id);
    stmt.run(mergeRequestId, zone.id, zone.level, JSON.stringify(files), verdict?.impact ?? null, verdict?.verdict ?? null);
  }
}

/** Live review owns an MR's zone rows once it has run — backfill leaves those MRs alone. */
export function hasLiveScore(db: DatabaseSync, mergeRequestId: number): boolean {
  return db.prepare(`SELECT 1 FROM scores WHERE merge_request_id = ? AND source = 'llm_live'`).get(mergeRequestId) !== undefined;
}

export function listZoneHitsForMr(db: DatabaseSync, mergeRequestId: number): ZoneHitRow[] {
  const rows = db
    .prepare(`SELECT * FROM zone_hits WHERE merge_request_id = ? ORDER BY CASE level WHEN 'red' THEN 0 WHEN 'amber' THEN 1 ELSE 2 END, zone_id`)
    .all(mergeRequestId) as unknown as RawZoneHit<ZoneHitRow>[];
  return rows.map(parseZoneHit);
}

export function listZoneHitsForProject(db: DatabaseSync, projectId: number): ProjectZoneHitRow[] {
  const rows = db
    .prepare(
      `SELECT zh.*, mr.mr_iid, mr.title, mr.author_username
       FROM zone_hits zh JOIN merge_requests mr ON mr.id = zh.merge_request_id
       WHERE mr.project_id = ?
       ORDER BY zh.created_at DESC`,
    )
    .all(projectId) as unknown as RawZoneHit<ProjectZoneHitRow>[];
  return rows.map(parseZoneHit);
}

export function setZoneHitVote(db: DatabaseSync, id: number, vote: "up" | "down" | null, note: string | null): void {
  db.prepare(`UPDATE zone_hits SET vote = ?, vote_note = ? WHERE id = ?`).run(vote, vote ? note : null, id);
}

/** Findings a reviewer tagged 'danger-zone' in this project — the human-taught red zone. */
export function listDangerTaggedFindings(
  db: DatabaseSync,
  projectId: number,
): { file: string; issue: string; merge_request_id: number; mr_iid: number }[] {
  return db
    .prepare(
      `SELECT DISTINCT f.file, f.issue, f.merge_request_id, mr.mr_iid
       FROM findings f
       JOIN finding_tags ft ON ft.finding_id = f.id AND ft.tag = 'danger-zone'
       JOIN merge_requests mr ON mr.id = f.merge_request_id
       WHERE mr.project_id = ? AND f.file IS NOT NULL
       ORDER BY f.created_at DESC`,
    )
    .all(projectId) as { file: string; issue: string; merge_request_id: number; mr_iid: number }[];
}
