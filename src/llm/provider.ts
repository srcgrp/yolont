import { CHANGE_TYPES, changeTypePromptSection, type ChangeType } from "../changeType.js";
import type { ZoneHit } from "../zones/zones.js";
import type { LlmReviewResponse } from "./schema.js";
import { numberDiffLines } from "../git.js";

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
  /** Free-text, per-review ask from whoever triggered this run — e.g. "focus on the retry
   * logic in the payment client, ignore unrelated lint churn." Optional, one-off, not
   * persisted as a convention or memory; unset for the unattended CI path. */
  reviewerFocus?: string;
  /** Zones the diff's files matched (matched in code, see src/zones). Empty/unset = no zone section. */
  zones?: ZoneHit[];
  /** Steer mode: the settled change type, whose checks go into the prompt. */
  changeType?: ChangeType;
  /** Label mode: ask the model to name the change type (change_type in the response). */
  askChangeType?: boolean;
  /** Re-review: what the previous round on this PR reported (src/rereview.ts). */
  priorFindings?: { category: string; file?: string; line?: number; issue: string }[];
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
        console.error(`[yolont] LLM call failed (attempt ${attempt + 1}/${attempts}): ${(err as Error).message}${(err as Error).cause ? ` (${String((err as Error).cause)})` : ""} — retrying in ${delayMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  throw lastError;
}

export interface LLMProvider {
  /** One call covering every llm/hybrid category — keeps cost/latency to a single request per MR. */
  review(input: ReviewInput): Promise<LlmReviewResponse>;
  /** Plain text answer to a free-form prompt (conventions generation). */
  complete(prompt: string): Promise<string>;
}

export class LlmParseError extends Error {
  /** The raw model output that failed to parse/validate — undefined for transport-level
   * failures (non-2xx, network error) where there's no model output to show. Callers
   * (e.g. the review TUI) print this on failure since the short message alone often
   * isn't enough to tell what the model actually did wrong. */
  constructor(
    message: string,
    public rawResponse?: string,
  ) {
    super(message);
  }
}

/**
 * Shared JSON schema shape for both providers. `category` is constrained to an enum of
 * the exact requested category names — without it, a model returning e.g. "Conventions"
 * or "pr hygiene" instead of "conventions"/"pr_hygiene" fails the lookup in index.ts
 * silently (that category just scores 0 with "LLM did not return this category"), which
 * is a scoring-corruption bug a human reviewing the diff would never catch.
 */
export function buildReviewJsonSchema(categoryNames: string[], zoneIds: string[] = [], withFocus = false): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      change_type: {
        type: "object",
        description: "Only when asked: what kind of change this is.",
        properties: { type: { type: "string", enum: [...CHANGE_TYPES] }, reason: { type: "string" } },
        required: ["type", "reason"],
      },
      ...(withFocus && {
        focus_notes: { type: "string", description: "What you checked for the reviewer's focus and what you found, including 'checked X, Y, Z — no issues'." },
      }),
      ...(zoneIds.length > 0 && {
        zone_verdicts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              zone_id: { type: "string", enum: zoneIds },
              impact: { type: "string", enum: ["none", "low", "high"] },
              verdict: { type: "string" },
            },
            required: ["zone_id", "impact", "verdict"],
          },
        },
      }),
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
                  line: { type: "number", description: "The number printed at the start of the diff line the issue is on (new-file numbering)." },
                  issue: { type: "string" },
                  suggestion: { type: "string" },
                },
                required: ["severity", "issue"],
              },
            },
            summary: { type: "string" },
          },
          required: ["category", "findings", "summary"],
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

${changeTypePromptSection({ steer: input.changeType, ask: input.askChangeType })}${input.reviewerFocus ? buildFocusPromptSection(input.reviewerFocus) : ""}Team conventions:
${input.conventions}

Author history (context only — do not penalize for past MRs, only for issues present in this diff):
${input.authorHistorySummary}

${input.zones?.length ? `${buildZonesPromptSection(input.zones)}\n` : ""}${input.priorFindings?.length ? buildPriorPromptSection(input.priorFindings) : ""}${input.truncated ? "NOTE: this diff was truncated to fit size limits; review only what is shown.\n" : ""}
Diff (each added "+" or unchanged " " line starts with its line number in the new file; removed "-" lines have none).
For a finding's "line", copy that number exactly from the line the issue is on, preferably a "+" line. Never count lines yourself.
${numberDiffLines(input.diff)}
`;
}

function buildPriorPromptSection(prior: NonNullable<ReviewInput["priorFindings"]>): string {
  const list = prior.map((f) => `- [${f.category}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""} — ` : ""}${f.issue}`).join("\n");
  return `The previous review of this PR (an earlier commit) reported:
${list}

For each one still present in the diff below, report it again in the same category and file, with the same wording, so it is tracked as still open. Leave out the ones that were fixed. Line numbers may have moved: use the current ones.

`;
}

function buildFocusPromptSection(focus: string): string {
  return `Reviewer's focus for this review (top priority — still score every category):
${focus}

How to apply it:
- Before scoring, go through the diff and list for yourself every changed line related to this focus (e.g. for "dependency injection": every constructor, provider, injection token, registration and consumer; for "wrong function call": every changed call site — check the callee, argument order/types and the return value use against what the diff shows).
- Check each one. Do not skip an item because it looks fine at a glance.
- Report every real issue you find as a finding in the best-fitting category.
- Fill focus_notes with one or two sentences: what you checked for this focus and what you found (say "no issues" explicitly if so).

`;
}

function buildZonesPromptSection(hits: ZoneHit[]): string {
  const zones = hits
    .map(({ zone, files, viaImport, feedback }) =>
      [
        `- ${zone.id} (${zone.level}): ${zone.why}`,
        zone.watch_for.length > 0 ? `  watch for: ${zone.watch_for.join("; ")}` : "",
        zone.budget ? `  budget: ${zone.budget}` : "",
        `  changed files here: ${files.map((f) => (viaImport?.includes(f) ? `${f} (not in this zone's folders, but imported by it — so it runs with it)` : f)).join(", ")}`,
        feedback?.length ? `  past reviewer feedback on this zone's flags (weight heavily):\n${feedback.map((f) => `    - ${f}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n");
  return `Sensitive zones this diff touches (red = runs on every start, request or render, or is hard to undo; amber = widely shared; green = rarely runs):
${zones}

For each zone above, add one zone_verdicts entry: impact none/low/high and one sentence naming the concrete effect, judged against that zone's own reason and watch-for list (e.g. "adds a blocking fetch at mount", "migration rewrites a large table without a batch"). This is independent of code quality, and must not change category findings or scores.
`;
}
