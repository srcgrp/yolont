import type { LlmReviewResponse } from "./schema.js";

export interface ReviewCategorySpec {
  name: string;
  /** Human description of what this category means, fed to the model as rubric context. */
  description: string;
}

export interface ReviewInput {
  diff: string;
  truncated: boolean;
  conventions: string;
  categories: ReviewCategorySpec[];
  /** e.g. "Recurring weak categories: conventions (avg 65/100 over last 5 MRs)." */
  authorHistorySummary: string;
}

/**
 * Retries a flaky call with exponential backoff. Free-tier LLM gateways in particular
 * fail transiently a lot — rate limits, transport-level "fetch failed", "model
 * unavailable" — and those are worth a couple of retries before giving up and scoring
 * the LLM categories 0 for the run. Not selective about error type: every failure
 * observed against OpenCode Zen's free tier has been transient, and a wasted retry on a
 * genuinely broken config just costs a few seconds.
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: { attempts?: number; baseDelayMs?: number } = {}): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 2000;
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < attempts - 1) {
        const delayMs = baseDelayMs * 2 ** attempt;
        console.error(`[pr-score] LLM call failed (attempt ${attempt + 1}/${attempts}): ${(err as Error).message} — retrying in ${delayMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  throw lastError;
}

export interface LLMProvider {
  /** One call covering every llm/hybrid category — keeps cost/latency to a single request per MR. */
  review(input: ReviewInput): Promise<LlmReviewResponse>;
}

export class LlmParseError extends Error {}

/**
 * Shared JSON schema shape for both providers. `category` is constrained to an enum of
 * the exact requested category names — without it, a model returning e.g. "Conventions"
 * or "pr hygiene" instead of "conventions"/"pr_hygiene" fails the lookup in index.ts
 * silently (that category just scores 0 with "LLM did not return this category"), which
 * is a scoring-corruption bug a human reviewing the diff would never catch.
 */
export function buildReviewJsonSchema(categoryNames: string[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      categories: {
        type: "array",
        items: {
          type: "object",
          properties: {
            category: { type: "string", enum: categoryNames },
            score: { type: "number", description: "Advisory only; the caller recomputes the real score from findings." },
            findings: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  severity: { type: "string", enum: ["minor", "major", "critical"] },
                  file: { type: "string" },
                  line: { type: "number" },
                  issue: { type: "string" },
                  suggestion: { type: "string" },
                },
                required: ["severity", "issue"],
              },
            },
            summary: { type: "string" },
          },
          required: ["category", "score", "findings", "summary"],
        },
      },
    },
    required: ["categories"],
  };
}

export function buildReviewPrompt(input: ReviewInput): string {
  const categoryList = input.categories.map((c) => `- ${c.name}: ${c.description}`).join("\n");
  return `You are reviewing a GitLab merge request diff against a team rubric.

Categories to score (0-100 each, return exactly one entry per category, using the same category name):
${categoryList}

Team conventions:
${input.conventions}

Author history (context only — do not penalize for past MRs, only for issues present in this diff):
${input.authorHistorySummary}

${input.truncated ? "NOTE: this diff was truncated to fit size limits; review only what is shown.\n" : ""}
Diff:
${input.diff}
`;
}
