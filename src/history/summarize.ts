import { HISTORY_CAP, type AuthorHistory, type AuthorHistoryRecord } from "./types.js";

export function appendHistoryRecord(history: AuthorHistory | null, author: string, record: AuthorHistoryRecord): AuthorHistory {
  const records = [...(history?.records ?? []), record].slice(-HISTORY_CAP);
  return { author, records };
}

export interface HistoryTrend {
  recentScores: number[];
  weakestCategory: { name: string; avgScore: number } | null;
}

export function computeTrend(history: AuthorHistory, lastN = 5): HistoryTrend {
  const recent = history.records.slice(-lastN);
  const recentScores = recent.map((r) => r.finalScore);

  const categoryTotals = new Map<string, { sum: number; count: number }>();
  for (const record of recent) {
    for (const [name, score] of Object.entries(record.categoryScores)) {
      const entry = categoryTotals.get(name) ?? { sum: 0, count: 0 };
      entry.sum += score;
      entry.count += 1;
      categoryTotals.set(name, entry);
    }
  }

  let weakestCategory: HistoryTrend["weakestCategory"] = null;
  for (const [name, { sum, count }] of categoryTotals) {
    const avg = sum / count;
    if (!weakestCategory || avg < weakestCategory.avgScore) {
      weakestCategory = { name, avgScore: Math.round(avg) };
    }
  }

  return { recentScores, weakestCategory };
}

/** Fed into the LLM prompt as context — never used to alter the deterministic score. */
export function summarizeHistoryForPrompt(history: AuthorHistory, lastN = 5): string {
  if (history.records.length === 0) {
    return "No prior PR-Score history for this author.";
  }
  const { recentScores, weakestCategory } = computeTrend(history, lastN);
  const scoreLine = `Last ${recentScores.length} score(s): ${recentScores.join(", ")}.`;
  const weakLine = weakestCategory
    ? ` Recurring weak category: '${weakestCategory.name}' (avg ${weakestCategory.avgScore}/100).`
    : "";

  // Populated only on records exported from the local memory DB (local/export/exportMemory.ts)
  // — a plain GitLab-notes rebuild never sets this, so this is a no-op until that export runs.
  const recent = history.records.slice(-lastN);
  const insights = Array.from(new Set(recent.flatMap((r) => r.insights ?? []))).slice(0, 5);
  const insightsLine = insights.length > 0 ? `\nLearned insights:\n${insights.map((i) => `- ${i}`).join("\n")}` : "";

  return scoreLine + weakLine + insightsLine;
}
