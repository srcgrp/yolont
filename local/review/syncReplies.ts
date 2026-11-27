import { changeLabel, type ForgeClient, type ProjectRef } from "../../src/forge/types.js";
import { openDb } from "../db/client.js";
import { findProjectId, getMergeRequestByProjectAndIid, insertFindingResponse, listFindingDiscussionsForMr } from "../db/repo.js";

export interface SyncRepliesOptions {
  forge: ForgeClient;
  project: ProjectRef;
  mrIid: number;
}

/**
 * Pulls back contributor replies on finding threads posted by `review` (see
 * insertFindingDiscussion in interactiveReview.ts). Read+DB only — no LLM cost; turning
 * the collected replies into insights is a separate, explicit `distill` run.
 */
export async function runSyncReplies(opts: SyncRepliesOptions): Promise<void> {
  const db = openDb();
  const client = opts.forge;
  // A path ("owner/repo") from a URL must become the numeric id the DB is keyed by.
  const forgeId = typeof opts.project === "number" || /^\d+$/.test(opts.project) ? opts.project : (await client.getProject(opts.project)).id;

  const dbProjectId = findProjectId(db, client.host, forgeId);
  const mrRow = dbProjectId === undefined ? undefined : getMergeRequestByProjectAndIid(db, dbProjectId, opts.mrIid);
  if (!mrRow) {
    throw new Error(`No tracked findings for ${client.host} project ${opts.project} ${changeLabel(client.type, opts.mrIid)} — run 'review' and post it first.`);
  }

  const trackedDiscussions = listFindingDiscussionsForMr(db, mrRow.id);
  if (trackedDiscussions.length === 0) {
    console.log(`[sync-replies] no finding threads tracked for this MR yet — nothing to sync.`);
    db.close();
    return;
  }

  const me = await client.getCurrentUser();
  const threads = await client.listMrDiscussionThreads(forgeId, opts.mrIid);
  const threadsById = new Map(threads.map((t) => [t.discussionId, t.notes]));

  let newReplies = 0;
  let threadsWithReplies = 0;

  for (const tracked of trackedDiscussions) {
    const notes = threadsById.get(tracked.discussion_id) ?? [];
    const replies = notes.filter((n) => n.id !== tracked.posted_note_id && n.authorUsername !== me.username);
    if (replies.length === 0) continue;

    let threadHasNewReply = false;
    for (const reply of replies) {
      const inserted = insertFindingResponse(db, {
        findingDiscussionId: tracked.id,
        noteId: reply.id,
        authorUsername: reply.authorUsername,
        body: reply.body,
        createdAt: reply.createdAt,
      });
      if (inserted) {
        newReplies++;
        threadHasNewReply = true;
      }
    }
    if (threadHasNewReply) threadsWithReplies++;
  }

  console.log(`[sync-replies] ${newReplies} repl${newReplies === 1 ? "y" : "ies"} across ${threadsWithReplies} finding thread(s).`);
  db.close();
}
