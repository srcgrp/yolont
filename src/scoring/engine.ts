import type { VolumeScaling } from "../rubric/schema.js";
import type { CategoryResult, Finding, FinalScoreResult, ScoredCategory, SeverityPenalties } from "./types.js";

/**
 * The LLM's own `score` field is advisory only — the real category
 * score is always recomputed here from findings + severity, so a model can
 * never freehand the number.
 */
export function scoreFromFindings(findings: Finding[], penalties: SeverityPenalties, volumeFactor = 1, preexistingFactor = 1, nitFactor = 1): number {
  // A pre-existing nit takes the smaller of the two discounts, not both.
  const factor = (f: Finding) => Math.min(f.tier === "nit" ? nitFactor : 1, f.origin === "pre-existing" ? preexistingFactor : 1);
  const totalPenalty = findings.reduce((sum, f) => sum + penalties[f.severity] * factor(f), 0) * volumeFactor;
  return Math.round(clamp(100 - totalPenalty, 0, 100));
}

/**
 * Penalty multiplier from MR size, so findings count as density rather than raw totals:
 * one major in a 1-file change hurts more than two criticals spread over 30 files.
 * Sublinear (exponent < 1) on purpose — reviewers catch proportionally fewer issues in
 * big diffs, so fully linear dilution would reward oversized MRs.
 */
export function volumeFactor(stats: { added: number; deleted: number; files: number }, cfg: VolumeScaling): number {
  const size = Math.max(1, stats.added + stats.deleted + cfg.lines_per_file * stats.files);
  return clamp((cfg.reference_size / size) ** cfg.exponent, cfg.min_factor, cfg.max_factor);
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
