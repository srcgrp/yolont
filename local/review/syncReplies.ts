import type { DatabaseSync } from "node:sqlite";
import { changeLabel, type ForgeClient, type ProjectRef } from "../../src/forge/types.js";
import { openDb } from "../db/client.js";
import { JSON_DATA_START } from "../../src/comment/render.js";
import { findProjectId, getMergeRequestByProjectAndIid, insertFindingResponse, listFindingDiscussionsForMr, upsertHumanComment } from "../db/repo.js";

export interface SyncRepliesOptions {
  forge: ForgeClient;
  project: ProjectRef;
  mrIid: number;
}

export interface SyncRepliesResult {
  /** Finding threads this review posted. 0 = nothing to sync (the review wasn't posted). */
  tracked: number;
  newReplies: number;
  updatedReplies: number;
  /** Threads that got a new or edited reply. */
  threads: number;
  /** Comments on the MR outside Yolont's threads (reviewers' own findings), new or edited. */
  humanComments: number;
}

/**
 * Pulls contributor replies (new and edited) on the finding threads `review` posted for one
 * MR. Read + DB only, no LLM cost; turning replies into insights is a separate `distill`.
 * Shared by `yolont sync-replies` and the panel's review page.
 */
/** Anything Yolont posted: a finding thread's first note, the score comment, a decision note. */
export const isYolontNote = (body: string) => /^\*\*\[[a-z]+\/[^\]]+\] Yolont finding\*\*/.test(body.trim()) || body.includes(JSON_DATA_START) || isDecisionNote(body);

/** A note `renderDecision` wrote (syncDecision.ts): what Yolont posts, not what a person said. */
export const isDecisionNote = (body: string) => /^(✅ \*\*Maintainer confirmed this finding\.\*\*|↩️ \*\*Finding withdrawn — the contributor was right\.\*\*|🏷️ `)/u.test(body.trim());

export async function syncRepliesForMr(db: DatabaseSync, forge: ForgeClient, forgeProject: ProjectRef, mrIid: number, mergeRequestId: number): Promise<SyncRepliesResult> {
  const tracked = listFindingDiscussionsForMr(db, mergeRequestId);
  const result: SyncRepliesResult = { tracked: tracked.length, newReplies: 0, updatedReplies: 0, threads: 0, humanComments: 0 };

  const all = await forge.listMrDiscussionThreads(forgeProject, mrIid);
  const threadsById = new Map(all.map((t) => [t.discussionId, t.notes]));
  // Everything outside Yolont's threads: reviewers' own comments, often what the review missed.
  const ours = new Set(tracked.map((t) => t.discussion_id));
  for (const t of all) {
    if (ours.has(t.discussionId)) continue;
    for (const n of t.notes) {
      if (isYolontNote(n.body)) continue;
      if (upsertHumanComment(db, { mergeRequestId, noteId: n.id, authorUsername: n.authorUsername, body: n.body, file: n.file, line: n.line, createdAt: n.createdAt })) result.humanComments++;
    }
  }
  for (const t of tracked) {
    const notes = threadsById.get(t.discussion_id) ?? [];
    // Every human reply counts, the reviewer's own included (a teammate answering on the thread they
    // posted is a reply too). Only Yolont's notes are skipped: the finding itself and decision notes,
    // ours by id and a teammate's by their fixed wording.
    const poster = notes.find((n) => n.id === t.posted_note_id)?.authorUsername;
    const replies = notes.filter((n) => n.id !== t.posted_note_id && n.id !== t.decision_note_id && !(n.authorUsername === poster && isDecisionNote(n.body)));
    let changed = false;
    for (const reply of replies) {
      const outcome = insertFindingResponse(db, { findingDiscussionId: t.id, noteId: reply.id, authorUsername: reply.authorUsername, body: reply.body, createdAt: reply.createdAt });
      if (outcome === "new") result.newReplies++;
      if (outcome === "updated") result.updatedReplies++;
      if (outcome) changed = true;
    }
    if (changed) result.threads++;
  }
  return result;
}

export const describeSyncReplies = (r: SyncRepliesResult): string =>
  [
    r.tracked === 0
      ? "No Yolont finding threads on this MR."
      : `${r.newReplies} new repl${r.newReplies === 1 ? "y" : "ies"}${r.updatedReplies ? `, ${r.updatedReplies} edited` : ""} across ${r.threads} of ${r.tracked} finding thread(s).`,
    `${r.humanComments} new or edited reviewer comment(s).`,
  ].join(" ");

/** `yolont sync-replies <MR/PR URL>`. */
export async function runSyncReplies(opts: SyncRepliesOptions): Promise<void> {
  const db = openDb();
  try {
    const client = opts.forge;
    // A path ("owner/repo") from a URL must become the numeric id the DB is keyed by.
    const forgeId = typeof opts.project === "number" || /^\d+$/.test(opts.project) ? opts.project : (await client.getProject(opts.project)).id;
    const dbProjectId = findProjectId(db, client.host, forgeId);
    const mrRow = dbProjectId === undefined ? undefined : getMergeRequestByProjectAndIid(db, dbProjectId, opts.mrIid);
    if (!mrRow) throw new Error(`No tracked findings for ${client.host} project ${opts.project} ${changeLabel(client.type, opts.mrIid)} — run 'review' and post it first.`);
    console.log(`[sync-replies] ${describeSyncReplies(await syncRepliesForMr(db, client, forgeId, opts.mrIid, mrRow.id))}`);
  } finally {
    db.close();
  }
}
