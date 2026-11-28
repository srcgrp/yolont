import type { DatabaseSync } from "node:sqlite";
import { createLlmProvider } from "../../src/llm/index.js";
import { insertInsight, listAuthorCorrections, listAuthorFindingResponses, listAuthors, type AuthorKey, type CorrectionRow, type FindingResponseRow } from "../db/repo.js";

export interface DistillOptions {
  /** One person; omit for everyone in the DB. */
  author?: AuthorKey;
  /** Scope to one GitLab project's corrections only — insights are tagged with this
   * project_id and won't surface in reviews of other repos (one repo's habit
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
  const authors = opts.author ? [opts.author] : listAuthors(db);

  for (const author of authors) {
    const corrections = listAuthorCorrections(db, author, 50, opts.projectId);
    const findingResponses = listAuthorFindingResponses(db, author, 50, opts.projectId);
    if (corrections.length === 0 && findingResponses.length === 0) {
      console.log(`[distill] ${author.username}@${author.host}: no corrections or finding replies yet — skipping.`);
      continue;
    }

    try {
      const bullets = await distillToInsights(corrections, findingResponses);
      const evidenceMrIds = [
        ...new Set([...corrections.map((c) => c.merge_request_id), ...findingResponses.map((r) => r.merge_request_id)]),
      ];
      for (const bullet of bullets) {
        insertInsight(db, {
          authorUsername: author.username,
          host: author.host,
          projectId: opts.projectId ?? null,
          category: null,
          insightText: bullet,
          evidenceMrIds,
        });
      }
      console.log(
        `[distill] ${author.username}@${author.host}: wrote ${bullets.length} insight(s) from ${corrections.length} correction(s) and ${findingResponses.length} finding repl${findingResponses.length === 1 ? "y" : "ies"}.`,
      );
    } catch (err) {
      console.error(`[distill] ${author.username}@${author.host}: failed: ${(err as Error).message}`);
    }
  }
}

/**
 * Reuses the existing structured-review contract (LLMProvider.review) rather than
 * adding a second parallel "summarize free text" API across all three providers — the
 * schema (category/score/findings/summary) is generic enough for this: one synthetic
 * "insights" category, corrections+reply text stands in for the "diff", and each returned
 * finding's `issue` field is one insight bullet. The `score` field is ignored entirely.
 *
 * Two distinct input kinds, both human-signal but different in nature: a correction is
 * the *reviewer* overriding a wrong automated score; a finding reply is the *contributor*
 * pushing back on or explaining one specific flagged issue. The prompt tells the model to
 * tell them apart rather than flattening both into "the automated review was wrong."
 */
async function distillToInsights(corrections: CorrectionRow[], findingResponses: FindingResponseRow[]): Promise<string[]> {
  const provider = createLlmProvider(process.env);
  const correctionsText = corrections
    .map(
      (c) =>
        `- [correction] [${c.category ?? "overall"}] was scored ${c.original_score}, human corrected to ${c.corrected_score}. Reason: ${c.reason}`,
    )
    .join("\n");
  const repliesText = findingResponses
    .map(
      (r) =>
        `- [contributor reply] [${r.severity}/${r.category}] finding at ${r.file ?? "?"}:${r.line ?? "?"}: "${r.issue}" — contributor replied: "${r.body}"`,
    )
    .join("\n");
  const combinedText = [correctionsText, repliesText].filter(Boolean).join("\n");

  const response = await provider.review({
    diff: combinedText,
    truncated: false,
    conventions: "",
    categories: [
      {
        name: "insights",
        description:
          "Not a code review — you are given human signal about prior automated PR reviews for one author, of two kinds. " +
          "'[correction]' lines are a human reviewer overriding a wrong automated score — extract what pattern the automation " +
          "got wrong. '[contributor reply]' lines are the contributor's own reply on one specific flagged finding — extract an " +
          "insight only when the reply shows the flagged pattern is actually intentional or acceptable in this codebase (so a " +
          "future review should stop flagging it); skip a reply that's just 'fixed' or an acknowledgement with no new " +
          "information. Extract 2-5 concise, reusable statements total that would help a future reviewer avoid repeating the " +
          "same mistake. Put each statement in a finding's `issue` field, severity 'minor' for all of them, no " +
          "file/line/suggestion needed.",
      },
    ],
    authorHistorySummary: "",
  });

  const insightsCategory = response.categories.find((c) => c.category === "insights");
  return (insightsCategory?.findings ?? []).map((f) => f.issue);
}
