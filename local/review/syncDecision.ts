import type { DatabaseSync } from "node:sqlite";
import type { ForgeClient } from "../../src/forge/types.js";

export type Vote = "up" | "down" | null;

/** Body of our decision reply, or null when there's nothing left to say (no vote, no tags). */
export function renderDecision(vote: Vote, note: string | null, tags: string[]): string | null {
  if (!vote && tags.length === 0) return null;
  const lines: string[] = [];
  if (vote === "up") lines.push(`✅ **Maintainer confirmed this finding.**${note ? ` ${note}` : ""}`);
  if (vote === "down") lines.push(`↩️ **Finding withdrawn — the contributor was right.**${note ? ` ${note}` : ""}`);
  if (tags.length > 0) lines.push(`🏷️ ${tags.map((t) => `\`${t}\``).join(" ")}`);
  return lines.join("\n\n");
}

/**
 * Mirrors a finding's current vote + tags into one reply on its forge thread, edited in
 * place (deleted when both are cleared). A 👎 resolves the thread; moving off a 👎
 * (`prevVote`) reopens it. Findings never posted as a thread (e.g. backfill) have nothing
 * to sync — returns false. DB state is already committed by the caller, so a GitLab failure
 * is recorded in decision_sync_error for retry rather than thrown.
 */
export async function syncFindingDecision(
  db: DatabaseSync,
  forgeFor: (host: string) => ForgeClient,
  findingId: number,
  prevVote: Vote,
): Promise<{ synced: boolean; error?: string }> {
  const row = db
    .prepare(
      `SELECT fd.id AS fd_id, fd.discussion_id, fd.decision_note_id, p.forge_host, p.forge_project_id, mr.mr_iid, fv.vote, fv.note,
              (SELECT GROUP_CONCAT(ft.tag) FROM finding_tags ft WHERE ft.finding_id = f.id) AS tags_concat
       FROM findings f
       JOIN merge_requests mr ON mr.id = f.merge_request_id
       JOIN projects p ON p.id = mr.project_id
       JOIN finding_discussions fd ON fd.merge_request_id = f.merge_request_id AND fd.file IS f.file AND fd.line IS f.line AND fd.issue = f.issue
       LEFT JOIN finding_votes fv ON fv.finding_id = f.id
       WHERE f.id = ? AND fd.origin IS NULL`, // a teammate's thread (imported) isn't yours to post on
    )
    .get(findingId) as
    | {
        fd_id: number;
        discussion_id: string;
        decision_note_id: number | null;
        forge_host: string;
        forge_project_id: string;
        mr_iid: number;
        vote: Vote;
        note: string | null;
        tags_concat: string | null;
      }
    | undefined;
  if (!row) return { synced: false };

  const body = renderDecision(row.vote, row.note, row.tags_concat ? row.tags_concat.split(",") : []);
  try {
    // Inside the try: a host with no token is recorded as a sync error, not thrown at the panel.
    const client = forgeFor(row.forge_host);
    let noteId = row.decision_note_id;
    if (body) {
      noteId = await client.upsertDiscussionReply(Number(row.forge_project_id), row.mr_iid, row.discussion_id, body, noteId);
    } else if (noteId != null) {
      await client.deleteDiscussionReply(Number(row.forge_project_id), row.mr_iid, row.discussion_id, noteId);
      noteId = null;
    }
    // Saved before resolving, so a resolve failure + Retry edits this note instead of posting a second one.
    db.prepare(`UPDATE finding_discussions SET decision_note_id = ? WHERE id = ?`).run(noteId, row.fd_id);
    if (row.vote === "down") await client.resolveDiscussion(Number(row.forge_project_id), row.mr_iid, row.discussion_id, true);
    else if (prevVote === "down") await client.resolveDiscussion(Number(row.forge_project_id), row.mr_iid, row.discussion_id, false);

    db.prepare(`UPDATE finding_discussions SET decision_sync_error = NULL WHERE id = ?`).run(row.fd_id);
    return { synced: true };
  } catch (err) {
    const error = (err as Error).message;
    db.prepare(`UPDATE finding_discussions SET decision_sync_error = ? WHERE id = ?`).run(error, row.fd_id);
    return { synced: false, error };
  }
}
