export interface AuthorHistoryRecord {
  projectId: number;
  mrIid: number;
  sha: string;
  scoredAt: string;
  finalScore: number;
  categoryScores: Record<string, number>;
  topFindings: string[];
}

export interface AuthorHistory {
  author: string;
  records: AuthorHistoryRecord[];
}

export const HISTORY_CAP = 50;
