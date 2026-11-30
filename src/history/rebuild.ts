import { JSON_DATA_END, JSON_DATA_START } from "../comment/render.js";
import type { ForgeClient, ProjectRef } from "../forge/types.js";
import { HISTORY_CAP, type AuthorHistory, type AuthorHistoryRecord } from "./types.js";

// Matches the exact markers render.ts wraps the JSON payload in — deliberately not a bare
// ```json fence, since a finding's `issue` text elsewhere in the same comment can itself
// contain a stray code fence and would otherwise be picked up instead.
const JSON_BLOCK_RE = new RegExp(`${escapeRegex(JSON_DATA_START)}\\s*\`\`\`json\\n([\\s\\S]*?)\\n\`\`\`\\s*${escapeRegex(JSON_DATA_END)}`);

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Pure and separately testable — see tests/history.roundtrip.test.ts. */
export function extractEmbeddedRecord(noteBody: string): AuthorHistoryRecord | null {
  const match = JSON_BLOCK_RE.exec(noteBody);
  if (!match?.[1]) return null;
  try {
    return JSON.parse(match[1]) as AuthorHistoryRecord;
  } catch {
    return null;
  }
}

/**
 * Reconstructs an author's history straight from their past Yolont MR
 * comments via the GitLab API. This is the durable source of truth; MinIO
 * (minioStore.ts) is just a cache in front of this to avoid re-scanning on
 * every run.
 */
export async function rebuildAuthorHistoryFromGitlab(
  client: ForgeClient,
  author: string,
  mrScanLimit = 20,
  within?: ProjectRef,
): Promise<AuthorHistory> {
  const pastMrs = await client.listAuthorMergeRequests(author, mrScanLimit, within);
  const records: AuthorHistoryRecord[] = [];

  for (const { projectId, iid } of pastMrs) {
    const notes = await client.listPrScoreNotes(projectId, iid).catch(() => []);
    for (const note of notes) {
      const record = extractEmbeddedRecord(note.body);
      if (record) records.push(record);
    }
  }

  records.sort((a, b) => a.scoredAt.localeCompare(b.scoredAt));
  return { author, records: records.slice(-HISTORY_CAP) };
}
