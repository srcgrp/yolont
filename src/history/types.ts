export interface AuthorHistoryRecord {
  /** GitLab numeric id, or "owner/repo" on GitHub. */
  projectId: number | string;
  mrIid: number;
  sha: string;
  scoredAt: string;
  finalScore: number;
  categoryScores: Record<string, number>;
  topFindings: string[];
  /**
   * Distilled author/team-level insights (see local/memory/distill.ts in the local-only
   * tooling), attached at export time. The CI path itself never sets this — optional and
   * backward-compatible so older records and the CI's own MinIO writes are unaffected.
   */
  insights?: string[];
}

export interface AuthorHistory {
  author: string;
  records: AuthorHistoryRecord[];
}

export const HISTORY_CAP = 50;
