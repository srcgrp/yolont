import type { DatabaseSync } from "node:sqlite";
import { listAuthorScores, type AuthorKey } from "../db/repo.js";

export interface AuthorTrend {
  recentScores: number[];
  /** Least-squares slope over recent scores (score/MR). Positive = improving. */
  slope: number;
  /** Naive one-step-ahead projection: last score + slope, clamped to [0, 100]. */
  projectedNextScore: number | null;
  label: "improving" | "declining" | "stable" | "insufficient-data";
}

const STABLE_SLOPE_THRESHOLD = 1.5; // score points per MR

/**
 * Forward-looking trend from real accumulated scores — plain least-squares linear
 * regression over (index, final_score), not a trained model. Deliberately simple and
 * transparent: this is the "statistical, not ML" half of the (a)+(b) memory design.
 */
export function computeAuthorTrend(db: DatabaseSync, author: AuthorKey, lastN = 10): AuthorTrend {
  const rows = listAuthorScores(db, author).slice(-lastN);
  const recentScores = rows.map((r) => r.final_score);

  if (recentScores.length < 2) {
    return { recentScores, slope: 0, projectedNextScore: recentScores[0] ?? null, label: "insufficient-data" };
  }

  const slope = leastSquaresSlope(recentScores);
  const last = recentScores[recentScores.length - 1]!;
  const projectedNextScore = Math.max(0, Math.min(100, Math.round(last + slope)));

  const label: AuthorTrend["label"] =
    slope > STABLE_SLOPE_THRESHOLD ? "improving" : slope < -STABLE_SLOPE_THRESHOLD ? "declining" : "stable";

  return { recentScores, slope, projectedNextScore, label };
}

function leastSquaresSlope(values: number[]): number {
  const n = values.length;
  const xs = Array.from({ length: n }, (_, i) => i);
  const xMean = xs.reduce((a, b) => a + b, 0) / n;
  const yMean = values.reduce((a, b) => a + b, 0) / n;

  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < n; i++) {
    numerator += (xs[i]! - xMean) * (values[i]! - yMean);
    denominator += (xs[i]! - xMean) ** 2;
  }
  return denominator === 0 ? 0 : numerator / denominator;
}
