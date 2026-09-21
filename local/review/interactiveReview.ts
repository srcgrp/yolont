import { confirm, intro, isCancel, log, multiselect, outro, select, spinner, text } from "@clack/prompts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { renderComment } from "../../src/comment/render.js";
import { scanDiffForSecrets } from "../../src/checks/secrets.js";
import { runDeterministicChecks } from "../../src/checks/runner.js";
import { DiffError, getMrDiff, isInsideGitWorkTree, truncateDiff } from "../../src/git.js";
import { GitlabClient } from "../../src/gitlab/client.js";
import { createLlmProvider, filterNoiseWithJev, LlmParseError, withRetry, type ReviewCategorySpec } from "../../src/llm/index.js";
import { loadRubric } from "../../src/rubric/loader.js";
import { computeFinalScore } from "../../src/scoring/engine.js";
import { DEFAULT_CATEGORY_DESCRIPTIONS, resolveCategory, type LlmOutcome } from "../../src/scoring/resolve.js";
import type { ScoredCategory } from "../../src/scoring/types.js";
import { listConventionFiles, resolveConventionsPath } from "../conventions/resolve.js";
import { openDb } from "../db/client.js";
import { insertCorrection, upsertMergeRequest, upsertProject, upsertScore } from "../db/repo.js";
import { buildAuthorHistorySummary } from "../memory/context.js";
import { computeAuthorTrend } from "../memory/trend.js";
import { CONVENTIONS_DIR, DEFAULT_CONVENTIONS_PATH, DEFAULT_RUBRIC_PATH } from "../paths.js";
import { clearSession, getCachedSession, saveSession } from "./sessionCache.js";

export interface ReviewOptions {
  projectId: number;
  mrIid: number;
  gitlabHost: string;
  gitlabToken: string;
  gitlabProjectUrl?: string;
  pipelineId?: number;
  rubricPath?: string;
  conventionsPath?: string;
  reviewerFocus?: string;
}

export async function runInteractiveReview(opts: ReviewOptions): Promise<void> {
  const db = openDb();
  const client = new GitlabClient({ host: opts.gitlabHost, token: opts.gitlabToken });

  intro(`pr-score local review — project ${opts.projectId}, MR !${opts.mrIid}`);

  const rubric = loadRubric(opts.rubricPath ?? DEFAULT_RUBRIC_PATH);
  const mr = await client.getMergeRequest(opts.projectId, opts.mrIid);
  const project = await client.getProject(opts.projectId);
  upsertProject(db, project);
  let conventionsPath = opts.conventionsPath ?? resolveConventionsPath(project.pathWithNamespace);
  if (!opts.conventionsPath && conventionsPath === DEFAULT_CONVENTIONS_PATH) {
    const files = listConventionFiles();
    const picked = await select({
      message: `No conventions file matched "${project.pathWithNamespace}" — pick one to use for this review`,
      options: files.map((f) => ({ value: f, label: f })),
      initialValue: "default.md",
    });
    if (isCancel(picked)) return cancelled(db);
    conventionsPath = join(CONVENTIONS_DIR, picked as string);
  }
  log.info(`Conventions: ${conventionsPath}`);

  const s = spinner();

  const cached = getCachedSession(opts.projectId, opts.mrIid, mr.sha);
  let finalScore: number;
  let pass: boolean;
  let scoredCategories: ScoredCategory[];
  let diffTruncated: boolean;
  let diffOmittedFiles: string[];

  if (cached) {
    log.info(`Resuming cached review from ${new Date(cached.savedAt).toLocaleString()} (diff + LLM skipped).`);
    if (cached.reviewerFocus) log.info(`Emphasis used: ${cached.reviewerFocus}`);
    finalScore = cached.finalScore;
    pass = cached.pass;
    scoredCategories = cached.scoredCategories;
    diffTruncated = cached.diffTruncated;
    diffOmittedFiles = cached.omittedFiles ?? [];
  } else {
    let reviewerFocus = opts.reviewerFocus;
    if (reviewerFocus === undefined) {
      const focusRaw = await text({
        message: "Anything specific to emphasize for this review? (optional, Enter to skip)",
        placeholder: "e.g. focus on the retry logic in the payment client, ignore unrelated lint churn",
      });
      if (isCancel(focusRaw)) return cancelled(db);
      reviewerFocus = String(focusRaw).trim() || undefined;
    }

    s.start("Fetching diff");
    let diff;
    try {
      if (await isInsideGitWorkTree()) {
        diff = await getMrDiff(
          { targetBranch: mr.targetBranch, baseSha: process.env.CI_MERGE_REQUEST_DIFF_BASE_SHA },
          rubric.max_diff_bytes,
        );
      } else {
        throw new DiffError("cwd is not a git checkout");
      }
    } catch {
      const text_ = await client.getMrDiffText(opts.projectId, opts.mrIid);
      diff = truncateDiff(text_, rubric.max_diff_bytes);
    }
    s.stop(
      `Diff fetched${diff.truncated ? " (truncated)" : ""}${diff.omittedFiles.length > 0 ? ` (${diff.omittedFiles.length} generated file(s) omitted)` : ""}`,
    );

    s.start("Scanning for secrets");
    const secretsResult = await scanDiffForSecrets(diff.text);
    const secretsBlocked = secretsResult.scannerFailed || secretsResult.findings.length > 0;
    s.stop(
      secretsResult.scannerFailed
        ? "gitleaks failed to run"
        : secretsResult.findings.length > 0
          ? `${secretsResult.findings.length} potential secret(s) found`
          : "clean",
    );
    if (secretsBlocked) {
      log.warn("Secrets check flagged this diff (or the scanner failed) — LLM will be skipped, same fail-closed policy as CI.");
    }

    const [jobs, testReportSummary] = opts.pipelineId
      ? await Promise.all([
          client.listPipelineJobs(opts.projectId, opts.pipelineId),
          client.getTestReportSummary(opts.projectId, opts.pipelineId),
        ])
      : [[], null];

    const detResults = runDeterministicChecks(rubric.categories, {
      diffText: diff.text,
      maxLines: rubric.max_lines,
      jobs,
      testReportSummary,
    });

    const llmCategories = rubric.categories.filter((c) => c.type === "llm" || c.type === "hybrid");
    let llmOutcome: LlmOutcome;

    if (secretsBlocked) {
      llmOutcome = { status: "skipped", reason: "secrets check" };
    } else if (llmCategories.length === 0) {
      llmOutcome = { status: "ok", categories: new Map() };
    } else {
      s.start("Running LLM review");
      try {
        const provider = createLlmProvider(process.env);
        const conventions = await readFile(conventionsPath, "utf8").catch(() => "(no CONVENTIONS.md found)");
        const categorySpecs: ReviewCategorySpec[] = llmCategories.map((c) => ({
          name: c.name,
          description: c.description ?? DEFAULT_CATEGORY_DESCRIPTIONS[c.name] ?? "Review this category based on the team conventions above.",
        }));
        // This is what closes the memory loop: local corrections/insights, not the
        // GitLab-notes history src/index.ts uses. Scoped to this project + global insights.
        const authorHistorySummary = buildAuthorHistorySummary(db, mr.authorUsername, opts.projectId);

        const response = await withRetry(() =>
          provider.review({ diff: diff.text, truncated: diff.truncated, conventions, categories: categorySpecs, authorHistorySummary, reviewerFocus }),
        );
        s.stop("LLM review complete");

        const findingCountBefore = response.categories.reduce((n, c) => n + c.findings.length, 0);
        if (process.env.TYPESAFE_API_KEY) {
          s.start("Cross-checking findings with Jev");
        }
        const filteredCategories = await filterNoiseWithJev(response.categories, diff.text, process.env);
        if (process.env.TYPESAFE_API_KEY) {
          const findingCountAfter = filteredCategories.reduce((n, c) => n + c.findings.length, 0);
          s.stop(`Jev cross-check complete (${findingCountBefore - findingCountAfter} of ${findingCountBefore} findings dropped as likely noise)`);
        }

        const categoryMap = new Map(filteredCategories.map((c) => [c.category, { findings: c.findings, summary: c.summary }]));
        llmOutcome = { status: "ok", categories: categoryMap };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        llmOutcome = { status: "error", reason: message };
        s.stop(`LLM review failed: ${message}`);
        if (err instanceof LlmParseError && err.rawResponse) {
          log.error(`Raw LLM response:\n${err.rawResponse.slice(0, 4000)}`);
        }
      }
    }

    const categoryResults = rubric.categories.map((category) =>
      resolveCategory(category, detResults, llmOutcome, rubric.severity_penalties),
    );
    ({ finalScore, pass, categories: scoredCategories } = computeFinalScore(categoryResults, rubric.threshold));
    diffTruncated = diff.truncated;
    diffOmittedFiles = diff.omittedFiles;

    saveSession({
      projectId: opts.projectId,
      mrIid: opts.mrIid,
      sha: mr.sha,
      finalScore,
      pass,
      scoredCategories,
      diffTruncated,
      omittedFiles: diffOmittedFiles,
      reviewerFocus,
    });
  }

  printScoreSummary(finalScore, pass, rubric.threshold, scoredCategories);

  const mrRow = upsertMergeRequest(db, {
    projectId: opts.projectId,
    mrIid: opts.mrIid,
    authorUsername: mr.authorUsername,
    sha: mr.sha,
    title: mr.title,
    mergedAt: null,
    source: "live",
  });

  const agree = await confirm({ message: `Agree with the computed score (${finalScore}/100)?` });
  if (isCancel(agree)) return cancelled(db);

  if (!agree) {
    const categoryChoices = await multiselect({
      message: "Which should be corrected? (space to toggle, enter to confirm)",
      options: [
        { value: "__overall__", label: `Overall score (${finalScore}/100)` },
        ...scoredCategories.map((c) => ({ value: c.name, label: `${c.name} (${c.score}/100)` })),
      ],
      required: true,
    });
    if (isCancel(categoryChoices)) return cancelled(db);
    const selectedCategories = categoryChoices as string[];

    const categoryCorrections = new Map<string, { score: number; note?: string }>();
    let overallCorrection: number | undefined;
    let appliedCount = 0;

    for (const categoryChoice of selectedCategories) {
      const isOverall = categoryChoice === "__overall__";
      const category = isOverall ? undefined : scoredCategories.find((c) => c.name === categoryChoice)!;
      const original = isOverall ? finalScore : category!.score;
      const label = isOverall ? "overall" : categoryChoice;

      if (category && category.findings.length > 0) {
        log.message(`Findings for ${label}:`);
        for (const f of category.findings) {
          const loc = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ""}` : "";
          log.message(`  - [${f.severity}]${loc} ${stripStrayTags(f.issue)}`);
          if (f.suggestion) log.message(`      suggestion: ${stripStrayTags(f.suggestion)}`);
        }
      }

      const correctedRaw = await text({
        message: `[${label}] Corrected score (was ${original}, Enter to keep)`,
        validate: (v) => {
          if ((v ?? "").trim() === "") return undefined;
          const n = Number(v);
          return Number.isFinite(n) && n >= 0 && n <= 100 ? undefined : "Enter a number 0-100";
        },
      });
      if (isCancel(correctedRaw)) return cancelled(db);
      const correctedRawTrimmed = String(correctedRaw).trim();
      const correctedScore = correctedRawTrimmed === "" ? original : Number(correctedRawTrimmed);

      const originalNote = category?.note ?? "";
      const correctedNoteRaw = await text({
        message: `[${label}] Corrected description (edit or leave as-is)`,
        initialValue: originalNote,
      });
      if (isCancel(correctedNoteRaw)) return cancelled(db);
      const correctedNoteTrimmed = String(correctedNoteRaw).trim();

      const noChange = correctedScore === original && correctedNoteTrimmed === originalNote.trim();
      if (noChange) {
        log.info(`[${label}] No change — skipping.`);
        continue;
      }

      const reasonRaw = await text({
        message: `[${label}] Why? (optional — becomes memory context for future reviews of this author)`,
      });
      if (isCancel(reasonRaw)) return cancelled(db);
      const reason = String(reasonRaw ?? "").trim();

      insertCorrection(db, {
        mergeRequestId: mrRow.id,
        category: isOverall ? null : (categoryChoice as string),
        originalScore: original,
        correctedScore,
        correctedNote: correctedNoteTrimmed || undefined,
        reason,
      });

      if (isOverall) {
        overallCorrection = correctedScore;
      } else {
        categoryCorrections.set(categoryChoice, { score: correctedScore, note: correctedNoteTrimmed || undefined });
      }
      appliedCount++;
    }

    if (appliedCount === 0) {
      log.info("No corrections applied.");
    } else {
      log.success(`${appliedCount} correction(s) saved — will be used as memory context in future reviews of this author.`);

      const updatedCategories = scoredCategories.map((c) => {
        const corr = categoryCorrections.get(c.name);
        return corr ? { ...c, score: corr.score, note: corr.note ?? c.note } : c;
      });
      const recomputedFinal = updatedCategories.reduce(
        (sum, c) => sum + (c.available ? (c.score * c.effectiveWeight) / 100 : 0),
        0,
      );
      scoredCategories = updatedCategories;
      finalScore = overallCorrection ?? Math.round(Math.min(100, Math.max(0, recomputedFinal)));
      pass = finalScore >= rubric.threshold;
    }
  }

  upsertScore(db, {
    mergeRequestId: mrRow.id,
    scoredAt: new Date().toISOString(),
    finalScore,
    categoryScores: Object.fromEntries(scoredCategories.map((c) => [c.name, c.score])),
    findings: scoredCategories.flatMap((c) => c.findings),
    source: "llm_live",
    modelUsed: process.env.ANTHROPIC_MODEL ?? process.env.OPENCODE_ZEN_MODEL ?? process.env.OLLAMA_MODEL,
  });

  const shouldPost = await confirm({
    message: "Post this score as a comment on the MR?",
    initialValue: false,
  });
  if (isCancel(shouldPost)) return cancelled(db);

  if (shouldPost) {
    const trend = computeAuthorTrend(db, mr.authorUsername);
    await client.upsertPrScoreNote(
      opts.projectId,
      opts.mrIid,
      renderComment({
        finalScore,
        pass,
        gate: rubric.gate,
        threshold: rubric.threshold,
        truncatedDiff: diffTruncated,
        omittedFiles: diffOmittedFiles,
        categories: scoredCategories,
        projectWebUrl: opts.gitlabProjectUrl ?? opts.gitlabHost,
        sha: mr.sha,
        trend: { recentScores: trend.recentScores, weakestCategory: null },
        record: {
          projectId: opts.projectId,
          mrIid: opts.mrIid,
          sha: mr.sha,
          scoredAt: new Date().toISOString(),
          finalScore,
          categoryScores: Object.fromEntries(scoredCategories.map((c) => [c.name, c.score])),
          topFindings: scoredCategories.flatMap((c) => c.findings.map((f) => f.issue)).slice(0, 5),
        },
      }),
    );
    log.success("Posted to GitLab.");
  } else {
    log.info("Not posted (read-only / local phase).");
  }

  clearSession(opts.projectId, opts.mrIid, mr.sha);
  outro("Done.");
  db.close();
}

// minimax-m3 (free-tier fallback) occasionally leaks its own JSON-delimiter
// tags (e.g. "</summary></item>") into free-text fields; strip for terminal display.
function stripStrayTags(s: string): string {
  return s.replace(/<\/?[a-z_]+>/gi, "").trim();
}

function printScoreSummary(finalScore: number, pass: boolean, threshold: number, categories: ScoredCategory[]): void {
  console.log("");
  console.log(`Score: ${finalScore}/100 (${pass ? "pass" : "fail"} vs threshold ${threshold})`);
  for (const c of categories) {
    const status = !c.available ? "excluded" : c.score >= 70 ? "ok" : "needs work";
    console.log(`  ${c.name.padEnd(20)} ${String(c.score).padStart(3)}/100  ${status}`);
    if (c.note) console.log(`    ${stripStrayTags(c.note)}`);
    for (const f of c.findings) {
      const loc = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ""}` : "";
      console.log(`    - [${f.severity}]${loc} ${stripStrayTags(f.issue)}`);
      if (f.suggestion) console.log(`        suggestion: ${stripStrayTags(f.suggestion)}`);
    }
  }
  console.log("");
}

function cancelled(db: ReturnType<typeof openDb>): void {
  outro("Cancelled.");
  db.close();
}
