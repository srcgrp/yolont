import type { DatabaseSync } from "node:sqlite";
import type { AuthorHistory, AuthorHistoryRecord } from "../../src/history/types.js";

/**
 * STUB — signature and design only, not wired up yet. Deliberately deferred until the
 * local data-gathering phase has actually proven itself (see the phase 2 plan's Context
 * section). Do not call this from `local/cli.ts` until then.
 *
 * Once ready, this reads `scores` + `insights` for one author from the local DB and
 * emits an `AuthorHistory` in exactly the shape `src/history/types.ts` already defines
 * (including the `insights` field added there for this purpose) — upload-ready to MinIO
 * at the same key `src/history/minioStore.ts` already uses
 * (`pr-score/authors/<author>.json`). No second artifact, no new CI-side reader: the CI
 * path's `summarizeHistoryForPrompt` (src/history/summarize.ts) already knows how to
 * read the `insights` field once it's present on a record.
 *
 * Sketch of the real implementation:
 *   1. `listAuthorScores(db, { host, username })` → one AuthorHistoryRecord per MR (parse
 *      category_scores_json/findings_json, take topFindings from findings).
 *   2. `listInsights(db, { host, username })` → attach as `insights` on the most recent record only
 *      (a snapshot of current understanding, not duplicated across every record).
 *   3. Return `{ author, records }`, capped to HISTORY_CAP like the CI path does.
 *   4. Caller (a future `local yolont export` command) PUTs the JSON to MinIO directly,
 *      reusing src/history/minioStore.ts's MinioHistoryStore.
 */
export function exportAuthorHistory(_db: DatabaseSync, _authorUsername: string): AuthorHistory {
  throw new Error(
    "exportAuthorHistory is not implemented yet — deferred until the local data-gathering phase has enough proven data. See local/export/exportMemory.ts.",
  );
}

// Re-exported only so the intended target type is visible from this file without a
// second lookup — not used by the stub itself.
export type { AuthorHistoryRecord };
