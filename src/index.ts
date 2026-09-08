import { readFile } from "node:fs/promises";
import { scanDiffForSecrets } from "./checks/secrets.js";
import { runDeterministicChecks } from "./checks/runner.js";
import { DiffError, getMrDiff, isInsideGitWorkTree, truncateDiff } from "./git.js";
import { GitlabClient } from "./gitlab/client.js";
import { evaluateSkipRules } from "./gitlab/skipRules.js";
import { rebuildAuthorHistoryFromGitlab } from "./history/rebuild.js";
import { MinioHistoryStore } from "./history/minioStore.js";
import { appendHistoryRecord, computeTrend, summarizeHistoryForPrompt } from "./history/summarize.js";
import type { AuthorHistory, AuthorHistoryRecord } from "./history/types.js";
import { createLlmProvider, LlmParseError, withRetry, type ReviewCategorySpec } from "./llm/index.js";
import { loadRubric, RubricError } from "./rubric/loader.js";
import type { Category } from "./rubric/schema.js";
import { computeFinalScore, scoreFromFindings } from "./scoring/engine.js";
import type { CategoryResult, Finding } from "./scoring/types.js";
import {
  renderComment,
  renderErrorComment,
  renderFastFailComment,
  renderSecretsBlockedComment,
  renderSecretsScanFailedComment,
  renderSkippedComment,
} from "./comment/render.js";

const DEFAULT_DESCRIPTIONS: Record<string, string> = {
  conventions: "Naming, structure, and style conventions. Flag deviations with the specific rule violated.",
  maintainability: "Readability, complexity, duplication, and architectural drift.",
  security: "Injection risks, unsafe deserialization, missing auth checks, and other OWASP-style issues.",
};

async function main(): Promise<number> {
  const env = process.env;

  const mrIid = env.CI_MERGE_REQUEST_IID ? Number(env.CI_MERGE_REQUEST_IID) : null;
  if (!mrIid) {
    console.log("[pr-score] Not a merge request pipeline — nothing to do.");
    return 0;
  }

  const projectId = Number(requireEnv(env, "CI_PROJECT_ID"));
  const pipelineId = Number(requireEnv(env, "CI_PIPELINE_ID"));
  const gitlabToken = requireEnv(env, "GITLAB_API_TOKEN");
  const gitlabHost = requireEnv(env, "CI_SERVER_URL");
  const projectWebUrl = env.CI_PROJECT_URL ?? gitlabHost;
  const rubricPath = env.RUBRIC_PATH ?? ".pr-reviewer/rubric.yml";
  const conventionsPath = env.CONVENTIONS_PATH ?? "CONVENTIONS.md";

  const gitlab = new GitlabClient({ host: gitlabHost, token: gitlabToken });
  const mr = await gitlab.getMergeRequest(projectId, mrIid);

  let rubric;
  try {
    rubric = loadRubric(rubricPath);
  } catch (err) {
    if (err instanceof RubricError) {
      await gitlab.upsertPrScoreNote(projectId, mrIid, renderErrorComment("rubric", err.message));
      console.error(`[pr-score] ${err.message}`);
      return 1;
    }
    throw err;
  }

  const skip = evaluateSkipRules(mr);
  if (skip.skip) {
    await gitlab.upsertPrScoreNote(projectId, mrIid, renderSkippedComment(skip.reason ?? "Skipped."));
    console.log(`[pr-score] ${skip.reason}`);
    return 0;
  }

  let diff;
  try {
    // Only attempt local git if cwd actually looks like a checkout — running this tool
    // ad-hoc against a project you haven't cloned (or from the tool's own directory
    // instead of the target repo's) should go straight to the API fallback instead of
    // failing on "not a git repository".
    if (await isInsideGitWorkTree()) {
      diff = await getMrDiff({ targetBranch: mr.targetBranch, baseSha: env.CI_MERGE_REQUEST_DIFF_BASE_SHA }, rubric.max_diff_bytes);
    } else {
      throw new DiffError("cwd is not a git checkout");
    }
  } catch (localErr) {
    try {
      const text = await gitlab.getMrDiffText(projectId, mrIid);
      diff = truncateDiff(text, rubric.max_diff_bytes);
      console.log("[pr-score] Using GitLab API diff (no local checkout available).");
    } catch (apiErr) {
      const message = `local: ${(localErr as Error).message}; API: ${(apiErr as Error).message}`;
      await gitlab.upsertPrScoreNote(projectId, mrIid, renderErrorComment("diff", message));
      console.error(`[pr-score] ${message}`);
      return 1;
    }
  }

  // Secrets are checked before anything else touches the GitLab API — a hit means an
  // immediate fail-closed return with no jobs/history/LLM cost spent on a blocked MR.
  const secretsResult = await scanDiffForSecrets(diff.text);
  if (secretsResult.scannerFailed) {
    // Our tooling broke, not the developer's diff — stay informational (exit 0) so a
    // missing/broken gitleaks layer in the image doesn't fail every MR in the repo.
    // The LLM is still skipped out of caution (never send an unscanned diff externally).
    await gitlab.upsertPrScoreNote(projectId, mrIid, renderSecretsScanFailedComment(secretsResult.scannerError ?? "unknown error"));
    console.error(`[pr-score] gitleaks could not run: ${secretsResult.scannerError}`);
    return 0;
  }
  if (secretsResult.findings.length > 0) {
    await gitlab.upsertPrScoreNote(projectId, mrIid, renderSecretsBlockedComment(secretsResult.findings));
    console.error(`[pr-score] Secrets detected (${secretsResult.findings.length}) — failing closed.`);
    return 1;
  }

  const [jobs, testReportSummary] = await Promise.all([
    gitlab.listPipelineJobs(projectId, pipelineId),
    gitlab.getTestReportSummary(projectId, pipelineId),
  ]);

  const detResults = runDeterministicChecks(rubric.categories, {
    diffText: diff.text,
    maxLines: rubric.max_lines,
    jobs,
    testReportSummary,
  });

  const buildBroken = rubric.categories.some((c) => {
    if (!c.source?.startsWith("job:")) return false;
    const result = detResults.get(c.name);
    return result?.available && result.score === 0;
  });

  // Fetched once and reused for both the LLM's context and the trend/persist step below —
  // avoids a second GitLab API scan on a resource-thin runner.
  const minio = createMinioStoreIfConfigured(env);
  const cachedHistory = minio ? await minio.get(mr.authorUsername) : null;
  const history: AuthorHistory = cachedHistory ?? (await rebuildAuthorHistoryFromGitlab(gitlab, mr.authorUsername));

  type LlmOutcome =
    | { status: "skipped"; reason: string }
    | { status: "error"; reason: string }
    | { status: "ok"; categories: Map<string, { findings: Finding[]; summary: string }> };

  const llmCategories = rubric.categories.filter((c) => c.type === "llm" || c.type === "hybrid");
  let llmOutcome: LlmOutcome;

  if (buildBroken) {
    llmOutcome = { status: "skipped", reason: "build/lint job failed this pipeline" };
  } else if (llmCategories.length === 0) {
    llmOutcome = { status: "ok", categories: new Map() };
  } else {
    try {
      const provider = createLlmProvider(env);
      const conventions = await readFile(conventionsPath, "utf8").catch(() => "(no CONVENTIONS.md found)");

      const categorySpecs: ReviewCategorySpec[] = llmCategories.map((c) => ({
        name: c.name,
        description: c.description ?? DEFAULT_DESCRIPTIONS[c.name] ?? "Review this category based on the team conventions above.",
      }));

      const response = await withRetry(() =>
        provider.review({
          diff: diff.text,
          truncated: diff.truncated,
          conventions,
          categories: categorySpecs,
          authorHistorySummary: summarizeHistoryForPrompt(history),
        }),
      );

      const requestedNames = new Set(categorySpecs.map((c) => c.name));
      for (const c of response.categories) {
        if (!requestedNames.has(c.category)) {
          // Defense in depth: the tool/format schema constrains `category` to an enum of
          // requested names, but that's a request-time hint, not a runtime guarantee for
          // every model — an unrecognized name here silently drops that category's score
          // in resolveLlmComponent, so it's worth a loud log even though we still proceed.
          console.error(`[pr-score] LLM returned unrecognized category name '${c.category}' — its score will be dropped.`);
        }
      }

      const categoryMap = new Map(response.categories.map((c) => [c.category, { findings: c.findings, summary: c.summary }]));
      llmOutcome = { status: "ok", categories: categoryMap };
    } catch (err) {
      const reason = err instanceof LlmParseError ? err.message : (err as Error).message;
      console.error(`[pr-score] LLM review failed: ${reason}`);
      llmOutcome = { status: "error", reason };
    }
  }

  const categoryResults: CategoryResult[] = rubric.categories.map((category) =>
    resolveCategory(category, detResults, llmOutcome, rubric.severity_penalties),
  );

  const { finalScore, pass, categories: scoredCategories } = computeFinalScore(categoryResults, rubric.threshold);

  // Fast-fail gets its own explanatory comment instead of a full score card.
  if (buildBroken) {
    await gitlab.upsertPrScoreNote(projectId, mrIid, renderFastFailComment("A build/lint job failed on this pipeline."));
  }

  const record: AuthorHistoryRecord = {
    projectId,
    mrIid,
    sha: mr.sha,
    scoredAt: new Date().toISOString(),
    finalScore,
    categoryScores: Object.fromEntries(scoredCategories.map((c) => [c.name, c.score])),
    topFindings: scoredCategories
      .flatMap((c) => c.findings.map((f) => f.issue))
      .slice(0, 5),
  };

  if (!buildBroken) {
    const trend = computeTrend(history);

    await gitlab.upsertPrScoreNote(
      projectId,
      mrIid,
      renderComment({
        finalScore,
        pass,
        gate: rubric.gate,
        threshold: rubric.threshold,
        truncatedDiff: diff.truncated,
        categories: scoredCategories,
        projectWebUrl,
        sha: mr.sha,
        trend,
        record,
      }),
    );

    if (minio) {
      await minio.put(mr.authorUsername, appendHistoryRecord(history, mr.authorUsername, record));
    }
  }

  console.log(`[pr-score] Final score: ${finalScore}/100 (${pass ? "pass" : "fail"} vs threshold ${rubric.threshold})`);

  if (rubric.gate && !pass) return 1;
  return 0;
}

function resolveCategory(
  category: Category,
  detResults: Map<string, { score: number; available: boolean; note?: string }>,
  llmOutcome:
    | { status: "skipped"; reason: string }
    | { status: "error"; reason: string }
    | { status: "ok"; categories: Map<string, { findings: Finding[]; summary: string }> },
  severityPenalties: { minor: number; major: number; critical: number },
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

  const llmComponent = resolveLlmComponent(category.name, llmOutcome, severityPenalties);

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
  llmOutcome:
    | { status: "skipped"; reason: string }
    | { status: "error"; reason: string }
    | { status: "ok"; categories: Map<string, { findings: Finding[]; summary: string }> },
  severityPenalties: { minor: number; major: number; critical: number },
): { available: boolean; score: number; findings: Finding[]; note?: string } {
  if (llmOutcome.status === "skipped") {
    return { available: false, score: 50, findings: [], note: `LLM skipped: ${llmOutcome.reason}` };
  }
  if (llmOutcome.status === "error") {
    return { available: true, score: 0, findings: [], note: `LLM parse error: ${llmOutcome.reason}` };
  }
  const found = llmOutcome.categories.get(categoryName);
  if (!found) {
    return { available: true, score: 0, findings: [], note: "LLM did not return this category" };
  }
  return {
    available: true,
    score: scoreFromFindings(found.findings, severityPenalties),
    findings: found.findings,
    note: found.summary,
  };
}

function createMinioStoreIfConfigured(env: NodeJS.ProcessEnv): MinioHistoryStore | null {
  const { MINIO_ENDPOINT, MINIO_ACCESS_KEY, MINIO_SECRET_KEY, MINIO_BUCKET } = env;
  if (!MINIO_ENDPOINT || !MINIO_ACCESS_KEY || !MINIO_SECRET_KEY || !MINIO_BUCKET) return null;
  return new MinioHistoryStore({
    endpoint: MINIO_ENDPOINT,
    accessKeyId: MINIO_ACCESS_KEY,
    secretAccessKey: MINIO_SECRET_KEY,
    bucket: MINIO_BUCKET,
  });
}

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`[pr-score] Unexpected error: ${(err as Error).stack ?? err}`);
    process.exit(1);
  });
