import { confirm, intro, isCancel, log, multiline, multiselect, outro, select, spinner, text } from "@clack/prompts";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import pc from "picocolors";
import { renderComment } from "../../src/comment/render.js";
import { scanDiffForSecrets } from "../../src/checks/secrets.js";
import { runDeterministicChecks } from "../../src/checks/runner.js";
import { DiffError, getMrDiff, isInsideGitWorkTree, resolveDiffPosition, truncateDiff } from "../../src/git.js";
import { GitlabClient, PR_SCORE_LABEL } from "../../src/gitlab/client.js";
import { createLlmProvider, filterNoiseWithJev, jevEnabled, LlmParseError, withRetry, type ReviewCategorySpec } from "../../src/llm/index.js";
import { loadRubric } from "../../src/rubric/loader.js";
import { computeFinalScore, volumeFactor } from "../../src/scoring/engine.js";
import { DEFAULT_CATEGORY_DESCRIPTIONS, resolveCategory, type LlmOutcome } from "../../src/scoring/resolve.js";
import type { ScoredCategory } from "../../src/scoring/types.js";
import { keepKnownVerdicts, loadZoneGraph, loadZones, matchZones, type ZoneReport } from "../../src/zones/zones.js";
import { listConventionFiles, resolveProjectFiles } from "../conventions/resolve.js";
import { openDb } from "../db/client.js";
import { insertCorrection, insertFindingDiscussion, upsertMergeRequest, upsertProject, upsertScore, upsertZoneHits } from "../db/repo.js";
import { applyZoneMemory, buildAuthorHistorySummary } from "../memory/context.js";
import { computeAuthorTrend } from "../memory/trend.js";
import { DEFAULT_CONVENTIONS_PATH } from "../paths.js";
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

  const mr = await client.getMergeRequest(opts.projectId, opts.mrIid);
  const project = await client.getProject(opts.projectId);
  // DB calls use dbProjectId; opts.projectId is GitLab's id, for API calls only.
  const dbProjectId = upsertProject(db, { ...project, host: opts.gitlabHost });
  const projectFiles = resolveProjectFiles(opts.gitlabHost, project.pathWithNamespace);
  const rubricPath = opts.rubricPath ?? projectFiles.rubric;
  const rubric = loadRubric(rubricPath);
  let conventionsPath = opts.conventionsPath ?? projectFiles.conventions;
  if (!conventionsPath) {
    const picked = await select({
      message: `No conventions for "${project.pathWithNamespace}" (looked in .ethos/ and ${projectFiles.dir}) — pick one for this review`,
      options: listConventionFiles().map((f) => ({ value: f, label: basename(f) })),
      initialValue: DEFAULT_CONVENTIONS_PATH,
    });
    if (isCancel(picked)) return cancelled(db);
    conventionsPath = picked as string;
  }
  log.info(`Conventions: ${conventionsPath}`);
  log.info(pc.dim(`Rubric: ${rubricPath}`));

  const s = spinner();

  const cached = getCachedSession(opts.projectId, opts.mrIid, mr.sha);
  let finalScore: number;
  let pass: boolean;
  let scoredCategories: ScoredCategory[];
  let diffTruncated: boolean;
  let diffOmittedFiles: string[];
  let sizeFactor: number;
  let zoneReport: ZoneReport | undefined;
  // Only the non-cached path below fetches the diff this run; a resumed cached session
  // skips it entirely. Kept around (rather than only living in that branch's scope) because
  // the posting loop needs the raw diff text to resolve each finding's line position —
  // re-fetched lazily there if this is still unset (see fetchDiffText).
  let diffText: string | undefined;

  if (cached) {
    log.info(`Resuming cached review from ${new Date(cached.savedAt).toLocaleString()} (diff + LLM skipped).`);
    if (cached.reviewerFocus) log.info(`Emphasis used: ${cached.reviewerFocus}`);
    finalScore = cached.finalScore;
    pass = cached.pass;
    scoredCategories = cached.scoredCategories;
    diffTruncated = cached.diffTruncated;
    diffOmittedFiles = cached.omittedFiles ?? [];
    sizeFactor = cached.volumeFactor ?? 1;
    zoneReport = cached.zoneReport;
  } else {
    let reviewerFocus = opts.reviewerFocus;
    if (reviewerFocus === undefined) {
      // showSubmit: Enter always inserts a newline (so pasted paragraphs with blank lines
      // don't submit early); Tab to the [ submit ] button, then Enter.
      const focusRaw = await multiline({
        message: "Anything specific to emphasize for this review? (optional — Tab then Enter to submit/skip)",
        placeholder: "e.g. focus on the retry logic in the payment client, ignore unrelated lint churn",
        showSubmit: true,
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
    diffText = diff.text;

    try {
      const zonesPath = projectFiles.zones;
      const zones = zonesPath ? loadZones(zonesPath) : null;
      if (zones) {
        const graph = projectFiles.zonesGraph ? loadZoneGraph(projectFiles.zonesGraph) : null;
        if (graph) log.info(pc.dim(`Zone graph from ${graph.generated_at}${graph.sha ? ` @ ${graph.sha.slice(0, 8)}` : ""}`));
        zoneReport = { zones, hits: matchZones(zones, diff.files, graph), verdicts: [] };
      }
      else log.info(pc.dim(`No zones.yaml in .ethos/ or ${projectFiles.dir} — only danger-zone tags apply.`));
    } catch (err) {
      log.warn(`${(err as Error).message} — continuing with danger-zone tags only.`);
    }
    zoneReport = applyZoneMemory(db, dbProjectId, zoneReport, diff.files);
    if (zoneReport) log.info(`Zones: ${zoneReport.hits.length} of ${zoneReport.zones.length} touched`);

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
        const authorHistorySummary = buildAuthorHistorySummary(db, mr.authorUsername, dbProjectId);

        const response = await withRetry(() =>
          provider.review({
            diff: diff.text,
            truncated: diff.truncated,
            conventions,
            categories: categorySpecs,
            authorHistorySummary,
            reviewerFocus,
            zones: zoneReport?.hits,
          }),
        );
        if (zoneReport) zoneReport.verdicts = keepKnownVerdicts(response.zone_verdicts, zoneReport.hits);
        s.stop("LLM review complete");
        if (reviewerFocus) log.info(`Focus check: ${response.focus_notes ?? pc.dim("(model returned no focus notes)")}`);

        const findingCountBefore = response.categories.reduce((n, c) => n + c.findings.length, 0);
        if (jevEnabled(process.env)) {
          s.start("Cross-checking findings with Jev");
        }
        const filteredCategories = await filterNoiseWithJev(response.categories, diff.text, process.env, authorHistorySummary, reviewerFocus);
        if (jevEnabled(process.env)) {
          const findingCountAfter = filteredCategories.reduce((n, c) => n + c.findings.length, 0);
          s.stop(`Jev cross-check complete (${findingCountBefore - findingCountAfter} of ${findingCountBefore} findings dropped as likely noise)`);

          response.categories.forEach((c, ci) => {
            const kept = filteredCategories[ci]?.findings ?? [];
            const dropped = c.findings.filter((f) => !kept.includes(f));
            for (const f of dropped) {
              const loc = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ""}` : "";
              log.warn(pc.dim(pc.strikethrough(`[jev-dropped] [${c.category}] [${f.severity}]${loc} ${stripStrayTags(f.issue)}`)));
            }
          });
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

    sizeFactor = volumeFactor(diff.stats, rubric.volume_scaling);
    const categoryResults = rubric.categories.map((category) =>
      resolveCategory(category, detResults, llmOutcome, rubric.severity_penalties, sizeFactor),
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
      volumeFactor: sizeFactor,
      reviewerFocus,
      zoneReport,
    });
  }

  printScoreSummary(finalScore, pass, rubric.threshold, scoredCategories);
  if (zoneReport) printZoneSummary(zoneReport);

  const mrRow = upsertMergeRequest(db, {
    projectId: dbProjectId,
    mrIid: opts.mrIid,
    authorUsername: mr.authorUsername,
    sha: mr.sha,
    title: mr.title,
    mergedAt: null,
    source: "live",
  });

  // Saved before the agree/correct prompts: corrections below are timestamped after
  // scored_at, so refreshScores applies them (and ignores ones from older reviews).
  upsertScore(db, {
    mergeRequestId: mrRow.id,
    scoredAt: new Date().toISOString(),
    finalScore,
    categoryScores: Object.fromEntries(scoredCategories.map((c) => [c.name, c.score])),
    findings: scoredCategories.flatMap((c) => c.findings.map((f) => ({ ...f, category: c.name }))),
    source: "llm_live",
    volumeFactor: sizeFactor,
    base: scoredCategories,
    modelUsed: process.env.ANTHROPIC_MODEL ?? process.env.OPENCODE_ZEN_MODEL ?? process.env.OLLAMA_MODEL,
  });
  if (zoneReport) upsertZoneHits(db, mrRow.id, zoneReport);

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
      // Same math refreshScores runs on the stored row, so the TUI and DB/panel agree.
      const recomputed = computeFinalScore(updatedCategories, rubric.threshold);
      scoredCategories = recomputed.categories;
      finalScore = overallCorrection ?? recomputed.finalScore;
      pass = finalScore >= rubric.threshold;
    }
  }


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
        zones: zoneReport,
      }),
    );
    log.success("Posted to GitLab.");

    const findingsWithFile = scoredCategories.flatMap((c) =>
      c.findings.filter((f) => f.file && f.line != null).map((f) => ({ ...f, category: c.name })),
    );
    if (findingsWithFile.length > 0 && diffText === undefined) {
      // Cached-session resume skipped the diff fetch entirely this run, but posting still
      // needs the raw diff to work out each finding's old_line/new_line (see below).
      diffText = await fetchDiffText(client, opts.projectId, opts.mrIid, mr.targetBranch, rubric.max_diff_bytes);
    }

    let postedThreads = 0;
    for (const finding of findingsWithFile) {
      // GitLab rejects a position that only sets new_line unless that line was actually
      // added — a comment on an unchanged/context line needs old_line too, or GitLab 400s
      // and the finding silently never appears as an inline comment (the original bug here:
      // whichever findings happened to land on context lines vs. added lines).
      const resolvedPosition = resolveDiffPosition(diffText!, finding.file!, finding.line!);
      if (!resolvedPosition) {
        log.warn(`Skipping finding thread for ${finding.file}:${finding.line} — line not found in the diff.`);
        continue;
      }

      const body = [
        `**[${finding.severity}/${finding.category}] PR-Score finding**`,
        "",
        finding.issue,
        finding.suggestion ? `\n_Suggestion: ${finding.suggestion}_` : "",
        "",
        "<sub>Reply here to explain or say you've fixed it — future reviews will use it as context.</sub>",
      ].join("\n");
      try {
        const { discussionId, noteId } = await client.postFindingDiscussion(opts.projectId, opts.mrIid, body, {
          ...mr.diffRefs,
          filePath: finding.file!,
          line: resolvedPosition.newLine,
          oldLine: resolvedPosition.oldLine,
        });
        insertFindingDiscussion(db, {
          mergeRequestId: mrRow.id,
          discussionId,
          category: finding.category,
          severity: finding.severity,
          issue: finding.issue,
          file: finding.file,
          line: finding.line,
          postedNoteId: noteId,
        });
        postedThreads++;
      } catch (err) {
        log.warn(`Could not post finding thread for ${finding.file}:${finding.line}: ${(err as Error).message}`);
      }
    }
    if (postedThreads > 0) log.success(`Posted ${postedThreads} finding thread(s) — replies can be pulled back with 'sync-replies'.`);
  } else {
    log.info("Not posted (read-only / local phase).");
  }

  const shouldLabel = await confirm({
    message: `Add the '${PR_SCORE_LABEL}' label to this MR on GitLab?`,
    initialValue: Boolean(shouldPost),
  });
  if (isCancel(shouldLabel)) return cancelled(db);
  if (shouldLabel && (await client.markReviewed(opts.projectId, opts.mrIid))) log.success(`Labeled '${PR_SCORE_LABEL}'.`);

  clearSession(opts.projectId, opts.mrIid, mr.sha);
  outro("Done.");
  db.close();
}

/** Same local-git-then-GitLab-API fallback as the main review flow's diff fetch, minus the
 * spinner/logging — used only to re-derive positions for posting when a cached session
 * resumed without ever fetching the diff this run. */
async function fetchDiffText(
  client: GitlabClient,
  projectId: number,
  mrIid: number,
  targetBranch: string,
  maxDiffBytes: number,
): Promise<string> {
  try {
    if (await isInsideGitWorkTree()) {
      const diff = await getMrDiff({ targetBranch, baseSha: process.env.CI_MERGE_REQUEST_DIFF_BASE_SHA }, maxDiffBytes);
      return diff.text;
    }
    throw new DiffError("cwd is not a git checkout");
  } catch {
    const text_ = await client.getMrDiffText(projectId, mrIid);
    return truncateDiff(text_, maxDiffBytes).text;
  }
}

// minimax-m3 (free-tier fallback) occasionally leaks its own JSON-delimiter
// tags (e.g. "</summary></item>") into free-text fields; strip for terminal display.
function stripStrayTags(s: string): string {
  return s.replace(/<\/?[a-z_]+>/gi, "").trim();
}

const SEVERITY_COLOR: Record<string, (s: string) => string> = {
  critical: pc.red,
  major: pc.yellow,
  minor: pc.gray,
};

function printScoreSummary(finalScore: number, pass: boolean, threshold: number, categories: ScoredCategory[]): void {
  const scoreColor = pass ? pc.green : pc.red;
  console.log("");
  console.log(`${pc.bold("Score:")} ${scoreColor(pc.bold(`${finalScore}/100`))} ${pass ? pc.green("(pass") : pc.red("(fail")} vs threshold ${threshold})`);
  for (const c of categories) {
    const status = !c.available ? pc.gray("excluded") : c.score >= 70 ? pc.green("ok") : pc.yellow("needs work");
    const scoreColorFn = !c.available ? pc.gray : c.score >= 70 ? pc.green : pc.yellow;
    const scorePadded = `${String(c.score).padStart(3)}/100`;
    console.log(`  ${pc.bold(c.name.padEnd(20))} ${scoreColorFn(scorePadded)}  ${status}`);
    if (c.note) console.log(pc.dim(`    ${stripStrayTags(c.note)}`));
    for (const f of c.findings) {
      const color = SEVERITY_COLOR[f.severity] ?? pc.white;
      const loc = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ""}` : "";
      console.log(`    - ${color(pc.bold(`[${f.severity}]`))}${pc.dim(loc)} ${stripStrayTags(f.issue)}`);
      if (f.suggestion) console.log(pc.cyan(`        suggestion: ${stripStrayTags(f.suggestion)}`));
    }
  }
  console.log("");
}

const LEVEL_COLOR = { red: pc.red, amber: pc.yellow, green: pc.green } as const;

function printZoneSummary(report: ZoneReport): void {
  if (report.hits.length === 0) return;
  console.log(pc.bold("Performance zones touched:"));
  for (const { zone, files, viaImport } of report.hits) {
    const verdict = report.verdicts.find((v) => v.zone_id === zone.id);
    console.log(`  ${LEVEL_COLOR[zone.level](pc.bold(`[${zone.level}]`))} ${zone.id}${verdict ? ` — impact ${verdict.impact}: ${stripStrayTags(verdict.verdict)}` : ""}`);
    console.log(pc.dim(`    ${files.map((f) => (viaImport?.includes(f) ? `${f} (via import)` : f)).join(", ")}`));
  }
  console.log("");
}

function cancelled(db: ReturnType<typeof openDb>): void {
  outro("Cancelled.");
  db.close();
}
