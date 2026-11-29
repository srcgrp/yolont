import type { DatabaseSync } from "node:sqlite";
import type { Zone, ZoneReport } from "../../src/zones/zones.js";
import { insightSource, ownerOfProject, projectOwners } from "../sync/source.js";
import { listAuthorCorrections, listDangerTaggedFindings, listInsights, listZoneHitsForProject, type AuthorKey } from "../db/repo.js";

/**
 * The local-DB equivalent of src/history/summarize.ts's summarizeHistoryForPrompt — but
 * this is what actually closes the memory loop: distilled `insights` and human
 * `corrections` (with their reasons) feed back into the LLM prompt for the next review,
 * which is the whole point of capturing them in the interactive TUI.
 */
export function buildAuthorHistorySummary(db: DatabaseSync, author: AuthorKey, projectId: number): string {
  // This text goes into the prompt: host is strict, and a host-wide insight is used only when it
  // belongs to this project's team data repo (company memory never colors a personal review).
  const owner = projectOwners();
  const here = ownerOfProject(db, projectId, owner);
  const insights = listInsights(db, { host: author.host, username: author.username, projectId })
    .filter((i) => insightSource(db, i, owner) === here)
    .slice(0, 5);
  // Imported from a repo that no longer owns this project (shared elsewhere since): left out.
  const corrections = listAuthorCorrections(db, author, 20, projectId)
    .filter((c) => !c.origin || c.origin === here)
    .slice(0, 5);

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

export const FLAGGED_DANGER_ZONE_ID = "flagged-danger";

/**
 * Closes the zones memory loop for one project (see PERF_ZONES.md):
 * - files whose earlier findings a reviewer tagged `danger-zone` become a synthetic red
 *   zone, matched against this diff in code like any YAML zone — so it works even for a
 *   project with no zones file yet;
 * - past 👍/👎 votes on each touched zone's verdicts ride along as prompt feedback.
 */
export function applyZoneMemory(db: DatabaseSync, projectId: number, report: ZoneReport | undefined, changedFiles: string[]): ZoneReport | undefined {
  const flagged = listDangerTaggedFindings(db, projectId);
  // ponytail: exact file match only; widen to the file's directory if tagged files churn through renames.
  const flaggedHere = [...new Set(flagged.filter((f) => changedFiles.includes(f.file)).map((f) => f.file))];

  if (flaggedHere.length > 0) {
    const zone: Zone = {
      id: FLAGGED_DANGER_ZONE_ID,
      level: "red",
      paths: [...new Set(flagged.map((f) => f.file))],
      why: "Reviewers tagged earlier findings in these files as danger-zone",
      watch_for: [...new Set(flagged.filter((f) => flaggedHere.includes(f.file)).map((f) => f.issue))].slice(0, 5),
    };
    report ??= { zones: [], hits: [], verdicts: [] };
    report = { ...report, zones: [zone, ...report.zones], hits: [{ zone, files: flaggedHere }, ...report.hits] };
  }
  if (!report) return undefined;

  const voted = listZoneHitsForProject(db, projectId).filter((h) => h.vote && h.verdict);
  return {
    ...report,
    hits: report.hits.map((hit) => {
      const feedback = voted
        .filter((h) => h.zone_id === hit.zone.id)
        .slice(0, 3)
        .map((h) => `${h.vote === "down" ? "rejected" : "confirmed"} on !${h.mr_iid}: "${h.verdict}"${h.vote_note ? ` — ${h.vote_note}` : ""}`);
      return feedback.length > 0 ? { ...hit, feedback } : hit;
    }),
  };
}
