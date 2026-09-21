import type { DatabaseSync } from "node:sqlite";
import { createLlmProvider } from "../../src/llm/index.js";
import { insertInsight, listAuthorCorrections, listAuthors, type CorrectionRow } from "../db/repo.js";

export interface DistillOptions {
  author?: string;
  /** Scope to one GitLab project's corrections only — insights are tagged with this
   * project_id and won't surface in reviews of other repos (a example-app-specific habit
   * shouldn't color a review on a repo with different conventions). Omit for the prior,
   * cross-repo behavior (insight tagged project_id NULL = global). */
  projectId?: number;
}

/**
 * On-demand (never automatic, to control LLM cost — see local/cli.ts): turns a human's
 * corrections into reusable insight bullets. Corrections are the highest-signal data
 * here (explicit "the automated score was wrong, here's why") — this is deliberately
 * scoped to corrections rather than also mining human_review_comments/findings, which
 * are numerous and noisy by comparison; that's a reasonable extension later once
 * correction volume alone proves the loop works.
 */
export async function runDistill(db: DatabaseSync, opts: DistillOptions = {}): Promise<void> {
  const authors = opts.author ? [{ username: opts.author }] : listAuthors(db);

  for (const author of authors) {
    const corrections = listAuthorCorrections(db, author.username, 50, opts.projectId);
    if (corrections.length === 0) {
      console.log(`[distill] ${author.username}: no corrections yet — skipping.`);
      continue;
    }

    try {
      const bullets = await distillCorrectionsToInsights(corrections);
      const evidenceMrIds = [...new Set(corrections.map((c) => c.merge_request_id))];
      for (const bullet of bullets) {
        insertInsight(db, {
          authorUsername: author.username,
          projectId: opts.projectId ?? null,
          category: null,
          insightText: bullet,
          evidenceMrIds,
        });
      }
      console.log(`[distill] ${author.username}: wrote ${bullets.length} insight(s) from ${corrections.length} correction(s).`);
    } catch (err) {
      console.error(`[distill] ${author.username}: failed: ${(err as Error).message}`);
    }
  }
}

/**
 * Reuses the existing structured-review contract (LLMProvider.review) rather than
 * adding a second parallel "summarize free text" API across all three providers — the
 * schema (category/score/findings/summary) is generic enough for this: one synthetic
 * "insights" category, corrections text stands in for the "diff", and each returned
 * finding's `issue` field is one insight bullet. The `score` field is ignored entirely.
 */
async function distillCorrectionsToInsights(corrections: CorrectionRow[]): Promise<string[]> {
  const provider = createLlmProvider(process.env);
  const correctionsText = corrections
    .map(
      (c) =>
        `- [${c.category ?? "overall"}] was scored ${c.original_score}, human corrected to ${c.corrected_score}. Reason: ${c.reason}`,
    )
    .join("\n");

  const response = await provider.review({
    diff: correctionsText,
    truncated: false,
    conventions: "",
    categories: [
      {
        name: "insights",
        description:
          "Not a code review — you are given a list of human corrections to prior automated PR scores for one author. " +
          "Extract 2-5 concise, reusable statements about this author's actual review patterns or preferences that would " +
          "help a future reviewer avoid repeating the same mistake. Put each statement in a finding's `issue` field, " +
          "severity 'minor' for all of them, no file/line/suggestion needed.",
      },
    ],
    authorHistorySummary: "",
  });

  const insightsCategory = response.categories.find((c) => c.category === "insights");
  return (insightsCategory?.findings ?? []).map((f) => f.issue);
}
