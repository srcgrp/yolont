import type { Category } from "../rubric/schema.js";
import type { JobSummary } from "../gitlab/client.js";
import { computeDiffStats, scoreDiffSize } from "./diffSize.js";
import { scoreFromJob, scoreFromTestReport, type DetPartial } from "./pipelineResults.js";

const JOB_SOURCE_PREFIX = "job:";

export interface DeterministicContext {
  diffText: string;
  maxLines: number;
  jobs: JobSummary[];
  testReportSummary: { total: number; success: number } | null;
}

/**
 * Resolves the deterministic component for every `deterministic`/`hybrid` category
 * (per its rubric `source`). `llm`-only categories are not touched here — they're
 * scored entirely from the single combined LLM call in the orchestrator.
 */
export function runDeterministicChecks(categories: Category[], ctx: DeterministicContext): Map<string, DetPartial> {
  const results = new Map<string, DetPartial>();

  for (const category of categories) {
    if (category.type === "llm") continue;

    const source = category.source ?? "";
    if (source === "diff_size") {
      const stats = computeDiffStats(ctx.diffText);
      const { score, note } = scoreDiffSize(stats, ctx.maxLines);
      results.set(category.name, { score, available: true, note });
    } else if (source === "test_report") {
      results.set(category.name, scoreFromTestReport(ctx.testReportSummary));
    } else if (source.startsWith(JOB_SOURCE_PREFIX)) {
      const nameSubstring = source.slice(JOB_SOURCE_PREFIX.length);
      results.set(category.name, scoreFromJob(ctx.jobs, nameSubstring, category.min_coverage));
    } else {
      results.set(category.name, {
        score: 50,
        available: false,
        note: `Unknown source '${source}' for category '${category.name}' — excluded from scoring.`,
      });
    }
  }

  return results;
}
