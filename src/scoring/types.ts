export type Severity = "minor" | "major" | "critical";

export interface Finding {
  severity: Severity;
  file?: string;
  line?: number;
  issue: string;
  suggestion?: string;
  /** Set by re-review (src/rereview.ts): "pre-existing" = on an unchanged context line of the diff. */
  origin?: "introduced" | "pre-existing";
  /** Re-review round this finding was first reported in. */
  firstRound?: number;
}

export interface SeverityPenalties {
  minor: number;
  major: number;
  critical: number;
}

/** One category's result, already reduced to a 0-100 score, ready for weighting. */
export interface CategoryResult {
  name: string;
  weight: number;
  /** false when a deterministic/hybrid category had no matching pipeline data this run. */
  available: boolean;
  score: number;
  findings: Finding[];
  /** Advisory only — e.g. the LLM's own self-reported score, or a "why neutral" explanation. */
  note?: string;
}

export interface ScoredCategory extends CategoryResult {
  /** Weight after redistributing unavailable categories' weight across available ones. */
  effectiveWeight: number;
}

export interface FinalScoreResult {
  categories: ScoredCategory[];
  finalScore: number;
  /** finalScore >= threshold — informational unless the rubric's `gate` is true. */
  pass: boolean;
}
