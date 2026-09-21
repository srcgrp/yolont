import type { DatabaseSync } from "node:sqlite";
import { listAuthorCorrections, listInsights } from "../db/repo.js";

/**
 * The local-DB equivalent of src/history/summarize.ts's summarizeHistoryForPrompt — but
 * this is what actually closes the memory loop: distilled `insights` and human
 * `corrections` (with their reasons) feed back into the LLM prompt for the next review,
 * which is the whole point of capturing them in the interactive TUI.
 */
export function buildAuthorHistorySummary(db: DatabaseSync, authorUsername: string, projectId?: number): string {
  const insights = listInsights(db, authorUsername, projectId).slice(0, 5);
  const corrections = listAuthorCorrections(db, authorUsername, 5, projectId);

  if (insights.length === 0 && corrections.length === 0) {
    return "No local memory yet for this author.";
  }

  const lines: string[] = [];
  if (insights.length > 0) {
    lines.push("Learned insights:");
    for (const insight of insights) lines.push(`- ${insight.insight_text}`);
  }
  if (corrections.length > 0) {
    lines.push("Recent human corrections (a reviewer disagreed with a prior automated score — weight these heavily):");
    for (const c of corrections) {
      const label = c.category ?? "overall";
      const reasonSuffix = c.reason?.trim() ? `: ${c.reason}` : "";
      lines.push(`- [${label}] was scored ${c.original_score}, human corrected to ${c.corrected_score}${reasonSuffix}`);
      if (c.corrected_note) lines.push(`  corrected description: ${c.corrected_note}`);
    }
  }
  return lines.join("\n");
}
