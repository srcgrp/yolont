import { scoreFromFindings } from "./engine.js";
import type { Category } from "../rubric/schema.js";
import type { CategoryResult, Finding } from "./types.js";

export const DEFAULT_CATEGORY_DESCRIPTIONS: Record<string, string> = {
  conventions: "Naming, structure, and style conventions. Flag deviations with the specific rule violated.",
  maintainability: "Readability, complexity, duplication, and architectural drift.",
  security: "Injection risks, unsafe deserialization, missing auth checks, and other OWASP-style issues.",
};

export type LlmOutcome =
  | { status: "skipped"; reason: string }
  | { status: "error"; reason: string }
  | { status: "ok"; categories: Map<string, { findings: Finding[]; summary: string }>; notRequested?: Set<string> };

export type DetPartialResult = { score: number; available: boolean; note?: string };

/**
 * Combines a category's deterministic and/or LLM components into the final per-category
 * result the scoring engine weights. Shared by the CI entrypoint (src/index.ts) and the
 * local-only tooling (local/mining/backfill.ts, local/review/interactiveReview.ts) — this
 * used to live only in src/index.ts's private scope, which made it unreusable since
 * index.ts self-executes `main()` and calls `process.exit` on import.
 */
export function resolveCategory(
  category: Category,
  detResults: Map<string, DetPartialResult>,
  llmOutcome: LlmOutcome,
  severityPenalties: { minor: number; major: number; critical: number },
  volumeFactor = 1,
  preexistingFactor = 1,
  nitFactor = 1,
): CategoryResult {
  if (category.type === "deterministic") {
    const det = detResults.get(category.name);
    return {
      name: category.name,
      weight: category.weight,
      available: det?.available ?? false,
      score: det?.score ?? 50,
      findings: [],
      note: det?.note,
    };
  }

  const llmComponent = resolveLlmComponent(category.name, llmOutcome, severityPenalties, volumeFactor, preexistingFactor, nitFactor);

  if (category.type === "llm") {
    return {
      name: category.name,
      weight: category.weight,
      available: llmComponent.available,
      score: llmComponent.score,
      findings: llmComponent.findings,
      note: llmComponent.note,
    };
  }

  // hybrid: blend deterministic + LLM components
  const det = detResults.get(category.name);
  if (!det) {
    return {
      name: category.name,
      weight: category.weight,
      available: llmComponent.available,
      score: llmComponent.score,
      findings: llmComponent.findings,
      note: `${llmComponent.note ?? ""} (no deterministic source configured)`.trim(),
    };
  }

  if (!det.available) {
    return {
      name: category.name,
      weight: category.weight,
      available: llmComponent.available,
      score: llmComponent.score,
      findings: llmComponent.findings,
      note: `${det.note ?? ""} — falling back to LLM-only score.`,
    };
  }

  if (!llmComponent.available) {
    return {
      name: category.name,
      weight: category.weight,
      available: det.available,
      score: det.score,
      findings: [],
      note: `${det.note ?? ""} (${llmComponent.note ?? "LLM component unavailable"})`,
    };
  }

  return {
    name: category.name,
    weight: category.weight,
    available: true,
    score: Math.round((det.score + llmComponent.score) / 2),
    findings: llmComponent.findings,
    note: [det.note, llmComponent.note].filter(Boolean).join(" "),
  };
}

function resolveLlmComponent(
  categoryName: string,
  llmOutcome: LlmOutcome,
  severityPenalties: { minor: number; major: number; critical: number },
  volumeFactor: number,
  preexistingFactor: number,
  nitFactor: number,
): { available: boolean; score: number; findings: Finding[]; note?: string } {
  if (llmOutcome.status === "skipped") {
    return { available: false, score: 50, findings: [], note: `LLM skipped: ${llmOutcome.reason}` };
  }
  if (llmOutcome.status === "error") {
    return { available: true, score: 0, findings: [], note: `LLM parse error: ${llmOutcome.reason}` };
  }
  // Left out by a quick review (src/risk.ts): unscored, so the weights renormalise. Not 0.
  if (llmOutcome.notRequested?.has(categoryName)) {
    return { available: false, score: 50, findings: [], note: "not reviewed at this depth" };
  }
  const found = llmOutcome.categories.get(categoryName);
  if (!found) {
    return { available: true, score: 0, findings: [], note: "LLM did not return this category" };
  }
  return {
    available: true,
    score: scoreFromFindings(found.findings, severityPenalties, volumeFactor, preexistingFactor, nitFactor),
    findings: found.findings,
    note: found.findings.length > 0 ? `${found.summary} (penalties ×${volumeFactor.toFixed(2)} for MR size)` : found.summary,
  };
}
