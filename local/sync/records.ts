import { randomUUID } from "node:crypto";
import { ChangeTypeSchema, type ChangeType } from "../../src/changeType.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { insertFindingResponse, refreshScores, scoreFromBase, upsertFindingsForScore, upsertMergeRequest, upsertProject, type ScoreBase } from "../db/repo.js";

/**
 * Memory repos, file side. A source folder holds one JSON file per record:
 *
 *   projects/<host>/<path>/records/<member>/<uid>.json
 *
 * Every member writes only their own folder, so git never has to merge two people's edits.
 * Export mirrors this DB's own rows (origin NULL) of bound projects into the member's folder;
 * import upserts everyone else's files by uid (origin = the source's name).
 */

/** "host/group/project", lowercased: how projects are named in manifests and config. */
export type ProjectKey = string;
export const projectKey = (host: string, path: string): ProjectKey => `${host}/${path}`.toLowerCase();

/** Folder of one project inside a source. ':' (a port) is illegal in Windows paths. */
export function sourceProjectDir(sourceDir: string, key: ProjectKey): string {
  const [host, ...path] = key.split("/");
  return join(sourceDir, "projects", host!.replace(/:/g, "_"), ...path);
}

const ProjectRef = z.object({ host: z.string().min(1), id: z.string().min(1), path: z.string().min(1), name: z.string() });
const MrRef = z.object({
  project: ProjectRef,
  iid: z.number().int().positive(),
  author: z.string().min(1),
  sha: z.string(),
  title: z.string(),
  mergedAt: z.string().nullable(),
  source: z.enum(["backfill", "live"]),
});
const FindingRef = z.object({ file: z.string().nullable(), line: z.number().int().nullable(), issue: z.string() });
const Base = { uid: z.string().uuid(), by: z.string().min(1) };
// A teammate's file is untrusted: ids end up in forge API paths (GitLab hex, GitHub numeric).
const NoteId = z.number().int().positive();
const Thread = z.object({
  discussionId: z.string().regex(/^[0-9a-f]{1,64}$/i),
  postedNoteId: NoteId,
  category: z.string(),
  severity: z.string(),
  file: z.string().nullable(),
  line: z.number().int().nullable(),
  issue: z.string(),
  replies: z.array(z.object({ noteId: NoteId, author: z.string().min(1), body: z.string(), createdAt: z.string() })),
});

const Review = z.object({
  ...Base,
  kind: z.literal("review"),
  mr: MrRef,
  scoredAt: z.string(),
  source: z.enum(["llm_backfill", "llm_live"]),
  finalScore: z.number(),
  changeType: ChangeTypeSchema.nullable().optional().catch(null),
  categoryScores: z.record(z.number()),
  findings: z.array(z.object({ category: z.string().optional(), severity: z.string(), issue: z.string(), file: z.string().optional(), line: z.number().optional() }).passthrough()),
  modelUsed: z.string().nullable(),
  volumeFactor: z.number(),
  base: z.unknown().nullable(),
  zoneHits: z.array(
    z.object({
      zoneId: z.string(),
      level: z.enum(["red", "amber", "green"]),
      files: z.array(z.string()),
      impact: z.enum(["none", "low", "high"]).nullable(),
      verdict: z.string().nullable(),
      vote: z.enum(["up", "down"]).nullable(),
      voteNote: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
  /** Findings posted as their own forge threads, with the replies fetched so far. */
  threads: z.array(Thread).optional(),
});
const Correction = z.object({
  ...Base,
  kind: z.literal("correction"),
  mr: MrRef,
  category: z.string().nullable(),
  originalScore: z.number(),
  correctedScore: z.number(),
  reason: z.string(),
  correctedNote: z.string().nullable(),
  createdAt: z.string(),
});
const Insight = z.object({
  ...Base,
  kind: z.literal("insight"),
  host: z.string().min(1),
  /** NULL = every project on this host. */
  project: ProjectRef.nullable(),
  author: z.string().nullable(),
  category: z.string().nullable(),
  text: z.string().min(1),
  evidence: z.array(MrRef),
  createdAt: z.string(),
});
const Vote = z.object({
  ...Base,
  kind: z.literal("vote"),
  mr: MrRef,
  finding: FindingRef,
  vote: z.enum(["up", "down"]),
  note: z.string(),
  correctionUid: z.string().nullable(),
  insightUid: z.string().nullable(),
  createdAt: z.string(),
});
const Tag = z.object({ ...Base, kind: z.literal("tag"), mr: MrRef, finding: FindingRef, tag: z.string(), createdAt: z.string() });

export const SyncRecord = z.discriminatedUnion("kind", [Review, Correction, Insight, Vote, Tag]);
export type SyncRecord = z.infer<typeof SyncRecord>;
type MrRef = z.infer<typeof MrRef>;

export interface SyncScope {
  /** Folder of the source's git clone. */
  dir: string;
  /** Source name; imported rows get it as `origin`. */
  name: string;
  /** This member's id: their records folder. */
  member: string;
  /** Projects to sync: the ones you chose this memory repo for (source.ts projectOwners). */
  projects: Set<ProjectKey>;
}

// ---------------------------------------------------------------- export

type MrRow = { mr_id: number; mr_iid: number; author_username: string; sha: string; title: string; merged_at: string | null; mr_source: "backfill" | "live"; forge_host: string; forge_project_id: string; path_with_namespace: string; project_name: string };
const MR_COLS = `mr.id AS mr_id, mr.mr_iid, mr.author_username, mr.sha, mr.title, mr.merged_at, mr.source AS mr_source,
  p.forge_host, p.forge_project_id, p.path_with_namespace, p.name AS project_name`;

const mrRef = (r: MrRow): MrRef => ({
  project: { host: r.forge_host, id: r.forge_project_id, path: r.path_with_namespace, name: r.project_name },
  iid: r.mr_iid,
  author: r.author_username,
  sha: r.sha,
  title: r.title,
  mergedAt: r.merged_at,
  source: r.mr_source,
});

/** Stable id for a row, assigned the first time it's shared. */
function uidFor(db: DatabaseSync, table: string, id: number, uid: string | null): string {
  if (uid) return uid;
  const next = randomUUID();
  db.prepare(`UPDATE ${table} SET uid = ? WHERE id = ?`).run(next, id);
  return next;
}

/** This DB's own records for the scope's projects. Assigns uids to rows shared for the first time. */
export function collectOwnRecords(db: DatabaseSync, scope: SyncScope): { key: ProjectKey; record: SyncRecord }[] {
  const out: { key: ProjectKey; record: SyncRecord }[] = [];
  const bound = (r: MrRow) => scope.projects.has(projectKey(r.forge_host, r.path_with_namespace));
  const keyOf = (r: MrRow) => projectKey(r.forge_host, r.path_with_namespace);
  const by = scope.member;

  const scores = db
    .prepare(`SELECT s.*, ${MR_COLS} FROM scores s JOIN merge_requests mr ON mr.id = s.merge_request_id JOIN projects p ON p.id = mr.project_id WHERE s.origin IS NULL AND p.forge_host IS NOT NULL`)
    .all() as unknown as (MrRow & { id: number; uid: string | null; scored_at: string; source: "llm_backfill" | "llm_live"; final_score: number; category_scores_json: string; findings_json: string; model_used: string | null; volume_factor: number; base_json: string | null; change_type: string | null })[];
  for (const s of scores.filter(bound)) {
    // The machine score, before anyone's corrections: those are their own records, and every
    // machine recomputes the total. So a teammate's correction never rewrites your review file.
    const machine = s.base_json ? scoreFromBase(JSON.parse(s.base_json) as ScoreBase, []) : { finalScore: s.final_score, categoryScores: JSON.parse(s.category_scores_json) as Record<string, number> };
    const hits = db.prepare(`SELECT * FROM zone_hits WHERE merge_request_id = ? ORDER BY zone_id`).all(s.mr_id) as unknown as { zone_id: string; level: "red" | "amber" | "green"; files_json: string; impact: "none" | "low" | "high" | null; verdict: string | null; vote: "up" | "down" | null; vote_note: string | null; created_at: string }[];
    out.push({
      key: keyOf(s),
      record: {
        kind: "review",
        uid: uidFor(db, "scores", s.id, s.uid),
        by,
        mr: mrRef(s),
        scoredAt: s.scored_at,
        source: s.source,
        finalScore: machine.finalScore,
        // Only when set: an untyped review keeps the exact file it had before this field existed.
        ...(s.change_type ? { changeType: s.change_type as ChangeType } : {}),
        categoryScores: machine.categoryScores,
        findings: JSON.parse(s.findings_json),
        modelUsed: s.model_used,
        volumeFactor: s.volume_factor,
        base: s.base_json ? JSON.parse(s.base_json) : null,
        zoneHits: hits.map((h) => ({ zoneId: h.zone_id, level: h.level, files: JSON.parse(h.files_json), impact: h.impact, verdict: h.verdict, vote: h.vote, voteNote: h.vote_note, createdAt: h.created_at })),
        ...threadsOf(db, s.mr_id),
      },
    });
  }

  const corrections = db
    .prepare(`SELECT c.*, ${MR_COLS} FROM corrections c JOIN merge_requests mr ON mr.id = c.merge_request_id JOIN projects p ON p.id = mr.project_id WHERE c.origin IS NULL AND p.forge_host IS NOT NULL`)
    .all() as unknown as (MrRow & { id: number; uid: string | null; category: string | null; original_score: number; corrected_score: number; reason: string; corrected_note: string | null; created_at: string })[];
  const correctionUids = new Map<number, string>();
  for (const c of corrections.filter(bound)) {
    const uid = uidFor(db, "corrections", c.id, c.uid);
    correctionUids.set(c.id, uid);
    out.push({ key: keyOf(c), record: { kind: "correction", uid, by, mr: mrRef(c), category: c.category, originalScore: c.original_score, correctedScore: c.corrected_score, reason: c.reason, correctedNote: c.corrected_note, createdAt: c.created_at } });
  }

  // An insight goes with its project, or — when it's for every project on a host — only if all
  // its evidence comes from this source's projects (it's then filed under the first of them).
  const insights = db.prepare(`SELECT * FROM insights WHERE origin IS NULL AND host IS NOT NULL`).all() as unknown as { id: number; uid: string | null; author_username: string | null; host: string; project_id: number | null; category: string | null; insight_text: string; evidence_mr_ids_json: string; created_at: string }[];
  const mrById = db.prepare(`SELECT ${MR_COLS} FROM merge_requests mr JOIN projects p ON p.id = mr.project_id WHERE mr.id = ?`);
  const projectById = db.prepare(`SELECT forge_host, forge_project_id, path_with_namespace, name FROM projects WHERE id = ?`);
  const insightUids = new Map<number, string>();
  for (const i of insights) {
    const evidence = (JSON.parse(i.evidence_mr_ids_json) as number[]).map((id) => mrById.get(id) as unknown as MrRow | undefined).filter((r): r is MrRow => !!r);
    let key: ProjectKey | undefined;
    let project: z.infer<typeof ProjectRef> | null = null;
    if (i.project_id != null) {
      const p = projectById.get(i.project_id) as unknown as { forge_host: string | null; forge_project_id: string; path_with_namespace: string; name: string } | undefined;
      if (!p?.forge_host) continue;
      key = projectKey(p.forge_host, p.path_with_namespace);
      project = { host: p.forge_host, id: p.forge_project_id, path: p.path_with_namespace, name: p.name };
    } else if (evidence.length > 0 && evidence.every(bound)) {
      key = keyOf(evidence[0]!);
    }
    if (!key || !scope.projects.has(key)) continue;
    const uid = uidFor(db, "insights", i.id, i.uid);
    insightUids.set(i.id, uid);
    out.push({ key, record: { kind: "insight", uid, by, host: i.host, project, author: i.author_username, category: i.category, text: i.insight_text, evidence: evidence.map(mrRef), createdAt: i.created_at } });
  }

  const votes = db
    .prepare(`SELECT v.*, f.file, f.line, f.issue, ${MR_COLS} FROM finding_votes v JOIN findings f ON f.id = v.finding_id JOIN merge_requests mr ON mr.id = f.merge_request_id JOIN projects p ON p.id = mr.project_id WHERE v.origin IS NULL AND p.forge_host IS NOT NULL`)
    .all() as unknown as (MrRow & { id: number; uid: string | null; vote: "up" | "down"; note: string; correction_id: number | null; insight_id: number | null; created_at: string; file: string | null; line: number | null; issue: string })[];
  for (const v of votes.filter(bound)) {
    out.push({
      key: keyOf(v),
      record: {
        kind: "vote",
        uid: uidFor(db, "finding_votes", v.id, v.uid),
        by,
        mr: mrRef(v),
        finding: { file: v.file, line: v.line, issue: v.issue },
        vote: v.vote,
        note: v.note,
        correctionUid: v.correction_id != null ? (correctionUids.get(v.correction_id) ?? null) : null,
        insightUid: v.insight_id != null ? (insightUids.get(v.insight_id) ?? null) : null,
        createdAt: v.created_at,
      },
    });
  }

  const tags = db
    .prepare(`SELECT t.*, f.file, f.line, f.issue, ${MR_COLS} FROM finding_tags t JOIN findings f ON f.id = t.finding_id JOIN merge_requests mr ON mr.id = f.merge_request_id JOIN projects p ON p.id = mr.project_id WHERE t.origin IS NULL AND p.forge_host IS NOT NULL`)
    .all() as unknown as (MrRow & { id: number; uid: string | null; tag: string; created_at: string; file: string | null; line: number | null; issue: string })[];
  for (const t of tags.filter(bound)) {
    out.push({ key: keyOf(t), record: { kind: "tag", uid: uidFor(db, "finding_tags", t.id, t.uid), by, mr: mrRef(t), finding: { file: t.file, line: t.line, issue: t.issue }, tag: t.tag, createdAt: t.created_at } });
  }
  return out;
}

export interface ExportResult {
  written: string[];
  deleted: string[];
}

/**
 * Mirrors this DB's own records into the member's folders. A file is only deleted when this DB
 * once wrote it (sync_exported) and the row is gone — so a fresh DB never wipes what you shared.
 * `dryRun` counts without touching anything (uids still get assigned).
 */
export function exportRecords(db: DatabaseSync, scope: SyncScope, dryRun = false): ExportResult {
  const written: string[] = [];
  const deleted: string[] = [];
  const own = collectOwnRecords(db, scope);
  const live = new Set<string>();
  const remember = db.prepare(`INSERT INTO sync_exported (uid, source, path) VALUES (?, ?, ?) ON CONFLICT (uid) DO UPDATE SET source = excluded.source, path = excluded.path`);
  for (const { key, record } of own) {
    const rel = join(relProjectDir(key), "records", scope.member, `${record.uid}.json`);
    live.add(record.uid);
    const file = join(scope.dir, rel);
    const text = `${JSON.stringify(record, null, 2)}\n`;
    if (existsSync(file) && readFileSync(file, "utf8") === text) continue;
    written.push(rel);
    if (dryRun) continue;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    remember.run(record.uid, scope.name, rel);
  }
  const exported = db.prepare(`SELECT uid, path FROM sync_exported WHERE source = ?`).all(scope.name) as unknown as { uid: string; path: string }[];
  for (const e of exported) {
    if (live.has(e.uid) || ownRowExists(db, e.uid)) continue; // still here, maybe just unbound
    deleted.push(e.path);
    if (dryRun) continue;
    rmSync(join(scope.dir, e.path), { force: true });
    db.prepare(`DELETE FROM sync_exported WHERE uid = ?`).run(e.uid);
  }
  return { written, deleted };
}

function relProjectDir(key: ProjectKey): string {
  return sourceProjectDir("", key).replace(/^[/\\]/, "");
}

function ownRowExists(db: DatabaseSync, uid: string): boolean {
  return ["scores", "corrections", "insights", "finding_votes", "finding_tags"].some((t) => !!db.prepare(`SELECT 1 FROM ${t} WHERE uid = ? AND origin IS NULL`).get(uid));
}

// ---------------------------------------------------------------- import

export interface ImportResult {
  imported: number;
  /** Own records found in the source but missing here (e.g. a fresh DB), restored as own rows. */
  restored: number;
  removed: number;
  /** Files that failed validation or don't belong where they sit. */
  rejected: string[];
}

/**
 * Reads every record of the scope's projects. Others' records become rows with origin = the
 * source; this member's own files restore rows a fresh DB lacks. With `prune`, rows imported
 * from this source whose file is gone are deleted — pass it only after a clean pull.
 */
export function importRecords(db: DatabaseSync, scope: SyncScope, prune = false): ImportResult {
  const result: ImportResult = { imported: 0, restored: 0, removed: 0, rejected: [] };
  const seen = new Set<string>();
  const files: { rel: string; record: SyncRecord; own: boolean }[] = [];

  for (const key of scope.projects) {
    const recordsDir = join(sourceProjectDir(scope.dir, key), "records");
    if (!existsSync(recordsDir)) continue;
    for (const member of readdirSync(recordsDir)) {
      const memberDir = join(recordsDir, member);
      for (const name of readdirSync(memberDir).filter((f) => f.endsWith(".json"))) {
        const rel = join(relProjectDir(key), "records", member, name);
        const parsed = (() => {
          try {
            return SyncRecord.safeParse(JSON.parse(readFileSync(join(memberDir, name), "utf8")));
          } catch {
            return null;
          }
        })();
        // A record must sit in its own project's folder, under its author's member folder.
        if (!parsed?.success || `${parsed.data.uid}.json` !== name || parsed.data.by !== member || !belongsTo(parsed.data, key)) {
          result.rejected.push(rel);
          continue;
        }
        files.push({ rel, record: parsed.data, own: member === scope.member });
      }
    }
  }

  // Order matters: votes point at corrections and insights; findings come from reviews.
  const order = ["review", "correction", "insight", "vote", "tag"];
  files.sort((a, b) => order.indexOf(a.record.kind) - order.indexOf(b.record.kind));
  const remember = db.prepare(`INSERT INTO sync_exported (uid, source, path) VALUES (?, ?, ?) ON CONFLICT (uid) DO NOTHING`);
  db.exec("BEGIN");
  try {
    for (const f of files) {
      seen.add(f.record.uid);
      if (f.own) {
        // Written by this DB and since deleted here: the deletion is waiting for the next export,
        // so don't bring it back (a fresh DB has no sync_exported rows and restores everything).
        if (db.prepare(`SELECT 1 FROM sync_exported WHERE uid = ?`).get(f.record.uid)) continue;
        if (findByUid(db, f.record) === undefined && applyRecord(db, f.record, null)) {
          remember.run(f.record.uid, scope.name, f.rel);
          result.restored++;
        }
        continue;
      }
      if (applyRecord(db, f.record, scope.name)) result.imported++;
    }
    if (prune) result.removed = pruneMissing(db, scope.name, seen);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return result;
}

function belongsTo(r: SyncRecord, key: ProjectKey): boolean {
  if (r.kind === "insight") {
    if (r.project) return projectKey(r.project.host, r.project.path) === key;
    return key.startsWith(`${r.host.toLowerCase()}/`) && r.evidence.every((e) => e.project.host.toLowerCase() === r.host.toLowerCase());
  }
  return projectKey(r.mr.project.host, r.mr.project.path) === key;
}

const TABLE: Record<SyncRecord["kind"], string> = { review: "scores", correction: "corrections", insight: "insights", vote: "finding_votes", tag: "finding_tags" };

function findByUid(db: DatabaseSync, r: SyncRecord): { id: number; origin: string | null } | undefined {
  return db.prepare(`SELECT id, origin FROM ${TABLE[r.kind]} WHERE uid = ?`).get(r.uid) as unknown as { id: number; origin: string | null } | undefined;
}

function ensureMr(db: DatabaseSync, m: MrRef): number {
  const projectId = upsertProject(db, { host: m.project.host, id: m.project.id, pathWithNamespace: m.project.path, name: m.project.name });
  const existing = db.prepare(`SELECT id FROM merge_requests WHERE project_id = ? AND mr_iid = ?`).get(projectId, m.iid) as unknown as { id: number } | undefined;
  return existing?.id ?? upsertMergeRequest(db, { projectId, mrIid: m.iid, authorUsername: m.author, sha: m.sha, title: m.title, mergedAt: m.mergedAt, source: m.source }).id;
}

function findingId(db: DatabaseSync, mrId: number, f: z.infer<typeof FindingRef>): number | undefined {
  const row = db.prepare(`SELECT id FROM findings WHERE merge_request_id = ? AND file IS ? AND line IS ? AND issue = ?`).get(mrId, f.file, f.line, f.issue) as unknown as { id: number } | undefined;
  return row?.id;
}

/** Every posted thread on the MR, yours and imported: a re-review by a teammate replaces your score (and its file), so the newest review carries all of them. Import only merges, so a thread coming back is a no-op. Omitted when none, so older files stay byte-identical. */
function threadsOf(db: DatabaseSync, mrId: number): { threads?: z.infer<typeof Thread>[] } {
  const rows = db.prepare(`SELECT * FROM finding_discussions WHERE merge_request_id = ? ORDER BY id`).all(mrId) as unknown as { id: number; discussion_id: string; posted_note_id: number; category: string; severity: string; file: string | null; line: number | null; issue: string }[];
  if (rows.length === 0) return {};
  const replies = db.prepare(`SELECT note_id, author_username, body, created_at FROM finding_responses WHERE finding_discussion_id = ? ORDER BY note_id`);
  return {
    threads: rows.map((t) => ({
      discussionId: t.discussion_id,
      postedNoteId: t.posted_note_id,
      category: t.category,
      severity: t.severity,
      file: t.file,
      line: t.line,
      issue: t.issue,
      replies: (replies.all(t.id) as unknown as { note_id: number; author_username: string; body: string; created_at: string }[]).map((n) => ({ noteId: n.note_id, author: n.author_username, body: n.body, createdAt: n.created_at })),
    })),
  };
}

/** Merges threads and replies in (never deletes: the forge thread still exists). A thread already here keeps its row, origin and decision note. Returns whether anything changed. */
function applyThreads(db: DatabaseSync, mrId: number, threads: z.infer<typeof Thread>[], origin: string | null): boolean {
  let changed = false;
  for (const t of threads) {
    let row = db.prepare(`SELECT id FROM finding_discussions WHERE merge_request_id = ? AND file IS ? AND line IS ? AND issue = ?`).get(mrId, t.file, t.line, t.issue) as unknown as { id: number } | undefined;
    if (!row) {
      const id = db.prepare(`INSERT INTO finding_discussions (merge_request_id, discussion_id, category, severity, issue, file, line, posted_note_id, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(mrId, t.discussionId, t.category, t.severity, t.issue, t.file, t.line, t.postedNoteId, origin).lastInsertRowid;
      row = { id: Number(id) };
      changed = true;
    }
    for (const n of t.replies) {
      if (insertFindingResponse(db, { findingDiscussionId: row.id, noteId: n.noteId, authorUsername: n.author, body: n.body, createdAt: n.createdAt })) changed = true;
    }
  }
  return changed;
}

/** Inserts or updates the row for one record. `origin` NULL = restoring this member's own row. Returns whether anything changed. */
function applyRecord(db: DatabaseSync, r: SyncRecord, origin: string | null): boolean {
  const existing = findByUid(db, r);
  if (existing && existing.origin !== origin) return false; // own row vs someone's file: never overwrite yours
  switch (r.kind) {
    case "review": {
      const mrId = ensureMr(db, r.mr);
      // Before the score checks below: a new reply changes nothing else in the record, and the
      // threads are real even when someone's newer review of the MR wins the score.
      const threadsChanged = applyThreads(db, mrId, r.threads ?? [], origin);
      let target = existing?.id;
      if (target === undefined) {
        // One score per MR and source across the team: the newest review wins.
        const current = db.prepare(`SELECT id, scored_at FROM scores WHERE merge_request_id = ? AND source = ?`).get(mrId, r.source) as unknown as { id: number; scored_at: string } | undefined;
        if (current && current.scored_at >= r.scoredAt) return threadsChanged;
        target = current?.id;
      }
      const values = [r.scoredAt, r.finalScore, JSON.stringify(r.categoryScores), JSON.stringify(r.findings), r.modelUsed, r.volumeFactor, r.base == null ? null : JSON.stringify(r.base), r.changeType ?? null, r.uid, origin];
      if (target === undefined) {
        db.prepare(`INSERT INTO scores (merge_request_id, source, scored_at, final_score, category_scores_json, findings_json, model_used, volume_factor, base_json, change_type, uid, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(mrId, r.source, ...values);
      } else {
        const before = db.prepare(`SELECT scored_at, findings_json, base_json, change_type FROM scores WHERE id = ?`).get(target) as unknown as { scored_at: string; findings_json: string; base_json: string | null; change_type: string | null };
        if (existing && before.scored_at === r.scoredAt && before.findings_json === values[3] && before.base_json === values[6] && before.change_type === values[7]) return threadsChanged;
        db.prepare(`UPDATE scores SET scored_at = ?, final_score = ?, category_scores_json = ?, findings_json = ?, model_used = ?, volume_factor = ?, base_json = ?, change_type = ?, uid = ?, origin = ? WHERE id = ?`).run(...values, target);
      }
      db.prepare(`DELETE FROM zone_hits WHERE merge_request_id = ?`).run(mrId);
      const hit = db.prepare(`INSERT INTO zone_hits (merge_request_id, zone_id, level, files_json, impact, verdict, vote, vote_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const h of r.zoneHits) hit.run(mrId, h.zoneId, h.level, JSON.stringify(h.files), h.impact, h.verdict, h.vote, h.voteNote, h.createdAt);
      upsertFindingsForScore(db, mrId, r.findings);
      refreshScores(db, mrId);
      return true;
    }
    case "correction": {
      const mrId = ensureMr(db, r.mr);
      const values = [r.category, r.originalScore, r.correctedScore, r.reason, r.correctedNote, r.createdAt];
      if (existing) {
        const changed = db.prepare(`UPDATE corrections SET category = ?, original_score = ?, corrected_score = ?, reason = ?, corrected_note = ?, created_at = ? WHERE id = ? AND NOT (category IS ? AND original_score = ? AND corrected_score = ? AND reason = ? AND corrected_note IS ? AND created_at = ?)`).run(...values, existing.id, ...values).changes;
        if (!changed) return false;
      } else {
        // created_at as recorded: refreshScores only applies corrections made after the score.
        db.prepare(`INSERT INTO corrections (merge_request_id, category, original_score, corrected_score, reason, corrected_note, created_at, uid, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(mrId, ...values, r.uid, origin);
      }
      refreshScores(db, mrId);
      return true;
    }
    case "insight": {
      const projectId = r.project ? upsertProject(db, { host: r.project.host, id: r.project.id, pathWithNamespace: r.project.path, name: r.project.name }) : null;
      const evidence = r.evidence.map((e) => ensureMr(db, e));
      const values = [r.author, r.host, projectId, r.category, r.text, JSON.stringify(evidence), r.createdAt];
      if (existing) {
        return !!db.prepare(`UPDATE insights SET author_username = ?, host = ?, project_id = ?, category = ?, insight_text = ?, evidence_mr_ids_json = ?, created_at = ? WHERE id = ? AND NOT (author_username IS ? AND host IS ? AND project_id IS ? AND category IS ? AND insight_text = ? AND evidence_mr_ids_json = ? AND created_at = ?)`).run(...values, existing.id, ...values).changes;
      }
      db.prepare(`INSERT INTO insights (author_username, host, project_id, category, insight_text, evidence_mr_ids_json, created_at, uid, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...values, r.uid, origin);
      return true;
    }
    case "vote": {
      if (existing) return false; // a vote is replaced by unvoting, which deletes the file
      const fid = findingId(db, ensureMr(db, r.mr), r.finding);
      // One vote per finding: whoever voted first keeps it.
      if (fid === undefined || db.prepare(`SELECT 1 FROM finding_votes WHERE finding_id = ?`).get(fid)) return false;
      const idOf = (table: string, uid: string | null) => (uid ? ((db.prepare(`SELECT id FROM ${table} WHERE uid = ?`).get(uid) as { id: number } | undefined)?.id ?? null) : null);
      db.prepare(`INSERT INTO finding_votes (finding_id, vote, note, correction_id, insight_id, created_at, uid, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(fid, r.vote, r.note, idOf("corrections", r.correctionUid), idOf("insights", r.insightUid), r.createdAt, r.uid, origin);
      return true;
    }
    case "tag": {
      if (existing) return false;
      const fid = findingId(db, ensureMr(db, r.mr), r.finding);
      if (fid === undefined) return false;
      return !!db.prepare(`INSERT INTO finding_tags (finding_id, tag, created_at, uid, origin) VALUES (?, ?, ?, ?, ?) ON CONFLICT (finding_id, tag) DO NOTHING`).run(fid, r.tag, r.createdAt, r.uid, origin).changes;
    }
  }
}

/** Removes rows imported from `source` whose file no longer exists there. */
function pruneMissing(db: DatabaseSync, source: string, seen: Set<string>): number {
  let removed = 0;
  for (const table of ["finding_tags", "finding_votes", "insights", "corrections", "scores"]) {
    const rows = db.prepare(`SELECT id, uid FROM ${table} WHERE origin = ?`).all(source) as unknown as { id: number; uid: string }[];
    for (const row of rows.filter((r) => !seen.has(r.uid))) {
      deleteRow(db, table, row.id);
      removed++;
    }
  }
  return removed;
}

function deleteRow(db: DatabaseSync, table: string, id: number): void {
  const mr = table === "corrections" ? (db.prepare(`SELECT merge_request_id FROM corrections WHERE id = ?`).get(id) as { merge_request_id: number }).merge_request_id : null;
  if (table === "insights") {
    db.prepare(`UPDATE finding_votes SET insight_id = NULL WHERE insight_id = ?`).run(id);
    db.prepare(`UPDATE human_review_comments SET insight_id = NULL WHERE insight_id = ?`).run(id); // "Add to memory" can be done again
  }
  if (table === "corrections") db.prepare(`UPDATE finding_votes SET correction_id = NULL WHERE correction_id = ?`).run(id);
  db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  if (mr != null) refreshScores(db, mr);
}

// ---------------------------------------------------------------- reset

export interface ResetResult {
  /** Your rows main never had (unsent reviews, corrections, insights, votes, tags): deleted. */
  discarded: number;
  /** Your rows you changed since main's copy: put back to it. */
  reverted: number;
  /** Your rows main has but you deleted here: brought back. */
  restored: number;
}

/**
 * Makes this DB's own records for the scope match the clone (already reset to main): drops what you
 * never sent, reverts what you changed, restores what you deleted. Others' rows are untouched.
 */
export function resetOwnRecords(db: DatabaseSync, scope: SyncScope): ResetResult {
  const result: ResetResult = { discarded: 0, reverted: 0, restored: 0 };
  const main = new Map<string, { rel: string; text: string; record: SyncRecord }>();
  for (const key of scope.projects) {
    const rel = join(relProjectDir(key), "records", scope.member);
    if (!existsSync(join(scope.dir, rel))) continue;
    for (const name of readdirSync(join(scope.dir, rel)).filter((f) => f.endsWith(".json"))) {
      const text = readFileSync(join(scope.dir, rel, name), "utf8");
      const parsed = (() => {
        try {
          return SyncRecord.safeParse(JSON.parse(text));
        } catch {
          return null;
        }
      })();
      if (parsed?.success && `${parsed.data.uid}.json` === name && belongsTo(parsed.data, key)) main.set(parsed.data.uid, { rel: join(rel, name), text, record: parsed.data });
    }
  }
  const order = ["review", "correction", "insight", "vote", "tag"];
  const toApply: SyncRecord[] = [];
  db.exec("BEGIN");
  try {
    const own = collectOwnRecords(db, scope);
    const ownUids = new Set(own.map((o) => o.record.uid));
    // Children first, so a vote never points at a deleted correction or insight.
    for (const { record } of [...own].sort((a, b) => order.indexOf(b.record.kind) - order.indexOf(a.record.kind))) {
      const m = main.get(record.uid);
      if (m && m.text === `${JSON.stringify(record, null, 2)}\n`) continue;
      const row = findByUid(db, record);
      if (!m) {
        if (row) deleteRow(db, TABLE[record.kind], row.id);
        result.discarded++;
        continue;
      }
      // Reviews, corrections and insights update in place; a vote or tag is replaced.
      if (row && (record.kind === "vote" || record.kind === "tag")) deleteRow(db, TABLE[record.kind], row.id);
      toApply.push(m.record);
      result.reverted++;
    }
    for (const m of main.values()) {
      if (ownUids.has(m.record.uid) || findByUid(db, m.record)) continue;
      toApply.push(m.record);
      result.restored++;
    }
    toApply.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
    for (const r of toApply) applyRecord(db, r, null);
    // What main holds is what this DB has sent: later deletions here are sent as deletions.
    db.prepare(`DELETE FROM sync_exported WHERE source = ?`).run(scope.name);
    const remember = db.prepare(`INSERT INTO sync_exported (uid, source, path) VALUES (?, ?, ?) ON CONFLICT (uid) DO UPDATE SET source = excluded.source, path = excluded.path`);
    for (const m of main.values()) remember.run(m.record.uid, scope.name, m.rel);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return result;
}
