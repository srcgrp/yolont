import type { CategoryResult, Finding, FinalScoreResult, ScoredCategory, SeverityPenalties } from "./types.js";

/**
 * The LLM's own `score` field is advisory only (PRD R-5) — the real category
 * score is always recomputed here from findings + severity, so a model can
 * never freehand the number.
 */
export function scoreFromFindings(findings: Finding[], penalties: SeverityPenalties): number {
  const totalPenalty = findings.reduce((sum, f) => sum + penalties[f.severity], 0);
  return clamp(100 - totalPenalty, 0, 100);
}

export function computeFinalScore(categories: CategoryResult[], threshold: number): FinalScoreResult {
  const availableWeight = categories.filter((c) => c.available).reduce((sum, c) => sum + c.weight, 0);

  const scored: ScoredCategory[] = categories.map((c) => {
    if (!c.available) {
      return { ...c, effectiveWeight: 0 };
    }
    // Renormalize so available categories' weights still sum to 100 when some are excluded.
    const effectiveWeight = availableWeight > 0 ? (c.weight / availableWeight) * 100 : 0;
    return { ...c, effectiveWeight };
  });

  const finalScoreRaw =
    availableWeight > 0
      ? scored.reduce((sum, c) => sum + (c.score * c.effectiveWeight) / 100, 0)
      : 50; // nothing was available this run — neutral, documented via each category's note

  const finalScore = Math.round(clamp(finalScoreRaw, 0, 100));

  return {
    categories: scored,
    finalScore,
    pass: finalScore >= threshold,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
