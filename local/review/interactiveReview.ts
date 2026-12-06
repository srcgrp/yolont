import { confirm, intro, isCancel, log, multiline, multiselect, outro, select, spinner, text } from "@clack/prompts";
import { CHANGE_TYPES, CHANGE_TYPE_LABELS, describeChangeType, fitsFiles, guessForSteer, hintFromMr, parseChangeTypeMode, type ChangeType, type ChangeTypeGuess } from "../../src/changeType.js";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import pc from "picocolors";
import { renderComment } from "../../src/comment/render.js";
import { readState, withState } from "../../src/rereview.js";
import { scanDiffForSecrets } from "../../src/checks/secrets.js";
import { runDeterministicChecks } from "../../src/checks/runner.js";
import { getMrDiff, resolveDiffPosition, truncateDiff, type DiffResult } from "../../src/git.js";
import { changeLabel, PR_SCORE_LABEL, type ForgeClient, type ProjectRef } from "../../src/forge/types.js";
import { createLlmProvider, createProviderFromProfile, filterNoiseWithJev, jevEnabled, LlmParseError, resolveVerification, verifyFindings, withRetry, type LLMProvider, type ReviewCategorySpec, type VerifyResult } from "../../src/llm/index.js";
import { getSecret } from "../config/secrets.js";
import { loadRubric } from "../../src/rubric/loader.js";
import { computeFinalScore, volumeFactor } from "../../src/scoring/engine.js";
import { DEFAULT_CATEGORY_DESCRIPTIONS, resolveCategory, type LlmOutcome } from "../../src/scoring/resolve.js";
import type { ScoredCategory } from "../../src/scoring/types.js";
import type { RenderInput } from "../../src/comment/render.js";
import { assessRisk, deepVoters, loadPolicy, narrowForDepth, type Policy, type RiskAssessment } from "../../src/risk.js";
import { keepKnownVerdicts, matchZones, type ZoneReport } from "../../src/zones/zones.js";
import { isCheckoutOf, listConventionFiles, resolveProjectFiles } from "../conventions/resolve.js";
import { loadConfig } from "../config/config.js";
import { openDb } from "../db/client.js";
import { sourceFor, syncSource } from "../sync/source.js";
import { insertCorrection, insertFindingDiscussion, upsertMergeRequest, upsertProject, upsertScore, upsertZoneHits, type RejectedFinding } from "../db/repo.js";
import { buildAuthorHistorySummary, zoneReportFor } from "../memory/context.js";
import { computeAuthorTrend } from "../memory/trend.js";
import { DEFAULT_CONVENTIONS_PATH } from "../paths.js";
import { clearSession, getCachedSession, saveSession } from "./sessionCache.js";

export interface ReviewOptions {
  forge: ForgeClient;
  project: ProjectRef;
  mrIid: number;
  pipelineId?: number;
  rubricPath?: string;
  conventionsPath?: string;
  reviewerFocus?: string;
  /** Finding verification: true/false overrides the rubric (CLI --verify / --no-verify). */
  verify?: boolean;
}

export async function runInteractiveReview(opts: ReviewOptions): Promise<void> {
  const db = openDb();
  const client = opts.forge;
  const change = changeLabel(client.type, opts.mrIid);

  const project = await client.getProject(opts.project);
  intro(`Yolont review — ${client.host}/${project.pathWithNamespace} ${change}`);
  // pid: the forge's numeric id, for API calls. dbProjectId: Yolont's own key, for DB calls.
  const pid = project.id;
  const mr = await client.getMergeRequest(pid, opts.mrIid);
  const dbProjectId = upsertProject(db, { ...project, host: client.host });
  const projectFiles = resolveProjectFiles(client.host, project.pathWithNamespace);
  const rubricPath = opts.rubricPath ?? projectFiles.rubric;
  const rubric = loadRubric(rubricPath);
  let conventionsPath = opts.conventionsPath ?? projectFiles.conventions;
  if (!conventionsPath) {
    const picked = await select({
      message: `No conventions for "${project.pathWithNamespace}" (looked in .yolont/ and ${projectFiles.dir}) — pick one for this review`,
      options: listConventionFiles().map((f) => ({ value: f, label: basename(f) })),
      initialValue: DEFAULT_CONVENTIONS_PATH,
    });
    if (isCancel(picked)) return cancelled(db);
    conventionsPath = picked as string;
  }
  log.info(`Conventions: ${conventionsPath}`);
  log.info(pc.dim(`Rubric: ${rubricPath}`));

  const s = spinner();

  // A saved review of this exact commit: resume it (no LLM cost) or review again from scratch.
  let cached = getCachedSession(pid, opts.mrIid, mr.sha);
  if (cached) {
    const choice = await select({
      message: `A review of this commit was saved ${new Date(cached.savedAt).toLocaleString()} (score ${cached.finalScore}/100)`,
      options: [
        { value: "resume", label: "Use the saved review", hint: "no new LLM call" },
        { value: "fresh", label: "Review again", hint: "fetch the diff and run the LLM again" },
      ],
    });
    if (isCancel(choice)) return cancelled(db);
    if (choice === "fresh") {
      clearSession(pid, opts.mrIid, mr.sha);
      cached = undefined;
    }
  }
  let finalScore: number;
  let pass: boolean;
  let scoredCategories: ScoredCategory[];
  let diffTruncated: boolean;
  let diffOmittedFiles: string[];
  let sizeFactor: number;
  let zoneReport: ZoneReport | undefined;
  let risk: RiskAssessment | undefined;
  let policy: Policy | null = null;
  let verifySummary: RenderInput["verification"];
  let rejected: RejectedFinding[] = [];
  let nitFactor = 1;
  // off | label (named by the review call) | steer (settled first, then type-specific checks)
  const typeMode = parseChangeTypeMode(loadConfig().changeType);
  let changeType: { type: ChangeType; reason: string } | null = null;
  let labelGuess: ChangeTypeGuess | null = null;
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
    risk = cached.risk;
    verifySummary = cached.verification;
    rejected = cached.rejected ?? [];
    if (risk) printRisk(risk);
    changeType = cached.changeType ?? null;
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
    const diff = await fetchDiff(client, pid, mr, project.pathWithNamespace, rubric.max_diff_bytes);
    s.stop(
      `Diff fetched${diff.truncated ? " (truncated)" : ""}${diff.omittedFiles.length > 0 ? ` (${diff.omittedFiles.length} generated file(s) omitted)` : ""}`,
    );
    diffText = diff.text;

    zoneReport = zoneReportFor(db, dbProjectId, projectFiles, diff.files, (level, msg) => (level === "warn" ? log.warn(msg) : log.info(pc.dim(msg))));
    if (zoneReport) log.info(`Zones: ${zoneReport.hits.length} of ${zoneReport.zones.length} touched`);
    try {
      policy = loadPolicy(projectFiles.policy);
      const zoneHits = [...(zoneReport?.hits ?? []), ...(zoneReport && diff.omittedFiles.length ? matchZones(zoneReport.zones, diff.omittedFiles) : [])];
      risk = assessRisk(policy, diff.text, { files: [...diff.files, ...diff.omittedFiles], lines: diff.stats.added + diff.stats.deleted, maxLines: rubric.max_lines, zoneHits, author: mr.authorUsername }) ?? undefined;
      if (risk) printRisk(risk);
    } catch (err) {
      log.warn(`${(err as Error).message}\nReviewing without risk tiers.`);
    }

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
    if (secretsResult.scannerFailed) {
      log.warn(
        `gitleaks couldn't run: ${secretsResult.scannerError}\nInstall or update it (v8+): https://github.com/gitleaks/gitleaks#installing — the LLM is skipped until it runs (fail-closed, same as CI).`,
      );
    } else if (secretsResult.findings.length > 0) {
      const list = secretsResult.findings.map((f) => `  ${f.file}:${f.line}  ${f.ruleId} (${f.description})`).join("\n");
      log.warn(
        `gitleaks flagged these lines, so the LLM is skipped (fail-closed, same as CI):\n${list}\nNot a real secret (a test fixture, a hash)? Add a \`gitleaks:allow\` comment on that line and push again.`,
      );
    }

    // Label: the free hint stands if the LLM is skipped; the picker after the review overrides it.
    if (typeMode === "label") {
      const h = hintFromMr(mr);
      changeType = h && { type: h.type, reason: h.reason };
    }
    // Steer: settle the type before the review. Free hints first; the classifier also sends the
    // diff to the LLM, so never when the secrets check blocked it.
    if (typeMode === "steer") {
      const hint = hintFromMr(mr);
      let guess = hint && fitsFiles(hint.type, diff.files) ? hint : null;
      if (!guess && !secretsBlocked) {
        s.start("Working out the change type");
        guess = await guessForSteer((p) => createLlmProvider(process.env).complete(p), mr, diff.text, diff.files);
        s.stop(guess ? `Change type: ${CHANGE_TYPE_LABELS[guess.type]}` : "Couldn't work out the change type");
      }
      const picked = await pickChangeType(guess, "The review checks this type's risks");
      if (picked === CANCEL) return cancelled(db);
      changeType = picked;
    }

    const [jobs, testReportSummary] = opts.pipelineId
      ? await Promise.all([
          client.listPipelineJobs(pid, opts.pipelineId),
          client.getTestReportSummary(pid, opts.pipelineId),
        ])
      : [[], null];

    const detResults = runDeterministicChecks(rubric.categories, {
      diffText: diff.text,
      maxLines: rubric.max_lines,
      jobs,
      testReportSummary,
    });

    let llmCategories = rubric.categories.filter((c) => c.type === "llm" || c.type === "hybrid");
    let notRequested: Set<string> | undefined;
    try {
      ({ categories: llmCategories, notRequested } = narrowForDepth(policy, risk, llmCategories));
      if (notRequested) log.info(`Quick review: ${llmCategories.map((c) => c.name).join(", ") || "no LLM call"} ${pc.dim(`(not reviewed: ${[...notRequested].join(", ")})`)}`);
    } catch (err) {
      log.warn((err as Error).message);
      if (risk) risk.mode = "report";
    }
    let llmOutcome: LlmOutcome;

    if (secretsBlocked) {
      llmOutcome = { status: "skipped", reason: "secrets check" };
    } else if (llmCategories.length === 0) {
      llmOutcome = { status: "ok", categories: new Map(), ...(notRequested ? { notRequested } : {}) };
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
        const authorHistorySummary = buildAuthorHistorySummary(db, { host: client.host, username: mr.authorUsername }, dbProjectId);

        const response = await withRetry(() =>
          provider.review({
            diff: diff.text,
            truncated: diff.truncated,
            conventions,
            categories: categorySpecs,
            authorHistorySummary,
            reviewerFocus,
            zones: zoneReport?.hits,
            changeType: typeMode === "steer" ? changeType?.type : undefined,
            askChangeType: typeMode === "label" && !hintFromMr(mr),
          }),
        );
        if (typeMode === "label" && !changeType && response.change_type) labelGuess = { ...response.change_type, from: "llm" };
        if (zoneReport) zoneReport.verdicts = keepKnownVerdicts(response.zone_verdicts, zoneReport.hits);
        s.stop("LLM review complete");
        if (reviewerFocus) log.info(`Focus check: ${response.focus_notes ?? pc.dim("(model returned no focus notes)")}`);

        let reviewed = response.categories;
        const verification = resolveVerification(rubric.verification, opts.verify === undefined ? process.env.YOLONT_VERIFY : opts.verify ? "1" : "0", deepVoters(policy, risk));
        if (verification.enabled) {
          nitFactor = verification.nit_penalty_factor;
          s.start(`Verifying findings (${verification.voters} voter(s))`);
          const voter = (i: number): LLMProvider => {
            const config = loadConfig();
            const profile = config.llmProfiles.find((p) => p.name === config.verifyProfiles?.[i]);
            // A saved key goes only to its own profile's provider.
            return profile ? createProviderFromProfile(profile, getSecret(`llm:${profile.name}`)) : provider;
          };
          const verified: VerifyResult = await verifyFindings(reviewed, diff.text, verification, (p, i) => withRetry(() => voter(i).complete(p), { attempts: 2 }), { memory: authorHistorySummary, focus: reviewerFocus });
          const total = reviewed.reduce((n, c) => n + c.findings.length, 0);
          s.stop(verified.unavailable ? pc.yellow(`Verification unavailable (${verified.unavailable}): all findings kept`) : `Verification: ${total - verified.rejected.length} of ${total} findings kept`);
          for (const r of verified.rejected) {
            const loc = r.finding.file ? ` ${r.finding.file}${r.finding.line ? `:${r.finding.line}` : ""}` : "";
            log.warn(pc.dim(`${pc.strikethrough(`[verify-dropped] [${r.category}] [${r.finding.severity}]${loc} ${stripStrayTags(r.finding.issue)}`)}${r.reasons.length ? `\n  ${r.reasons.join(" · ")}` : ""}`));
          }
          reviewed = verified.categories;
          rejected = verified.rejected.map(({ category, finding: f, reasons }) => ({ category, severity: f.severity, file: f.file, line: f.line, issue: f.issue, reasons }));
          verifySummary = { dropped: verified.rejected.length, unavailable: verified.unavailable, nitHandling: verification.nit_handling, nitFactor };
        }

        const findingCountBefore = reviewed.reduce((n, c) => n + c.findings.length, 0);
        const useJev = jevEnabled(process.env) && verification.use_jev !== "off";
        if (useJev) {
          s.start("Cross-checking findings with Jev");
        }
        const filteredCategories = useJev ? await filterNoiseWithJev(reviewed, diff.text, process.env, authorHistorySummary, reviewerFocus) : reviewed;
        if (useJev) {
          const findingCountAfter = filteredCategories.reduce((n, c) => n + c.findings.length, 0);
          s.stop(`Jev cross-check complete (${findingCountBefore - findingCountAfter} of ${findingCountBefore} findings dropped as likely noise)`);

          reviewed.forEach((c, ci) => {
            const kept = filteredCategories[ci]?.findings ?? [];
            const dropped = c.findings.filter((f) => !kept.includes(f));
            for (const f of dropped) {
              const loc = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ""}` : "";
              log.warn(pc.dim(pc.strikethrough(`[jev-dropped] [${c.category}] [${f.severity}]${loc} ${stripStrayTags(f.issue)}`)));
            }
          });
        }

        const categoryMap = new Map(filteredCategories.map((c) => [c.category, { findings: c.findings, summary: c.summary }]));
        llmOutcome = { status: "ok", categories: categoryMap, ...(notRequested ? { notRequested } : {}) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        llmOutcome = { status: "error", reason: message };
        s.stop(`LLM review failed: ${message}`);
        if (err instanceof LlmParseError && err.rawResponse) {
          log.error(`Raw LLM response:\n${err.rawResponse.slice(0, 4000)}`);
        }
      }
    }

    // Label: confirm after the review (the paid result is kept whatever you pick; Esc keeps the suggestion).
    if (typeMode === "label" && llmOutcome.status === "ok") {
      const hint = hintFromMr(mr);
      const guess = hint ?? labelGuess;
      const picked = await pickChangeType(guess, "A label only; the review is done");
      changeType = picked === CANCEL ? (guess && { type: guess.type, reason: guess.reason }) : picked;
    }

    sizeFactor = volumeFactor(diff.stats, rubric.volume_scaling);
    const categoryResults = rubric.categories.map((category) =>
      resolveCategory(category, detResults, llmOutcome, rubric.severity_penalties, sizeFactor, 1, nitFactor),
    );
    ({ finalScore, pass, categories: scoredCategories } = computeFinalScore(categoryResults, rubric.threshold));
    diffTruncated = diff.truncated;
    diffOmittedFiles = diff.omittedFiles;

    saveSession({
      projectId: pid,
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
      risk,
      verification: verifySummary,
      rejected,
      changeType,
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
    categoryScores: Object.fromEntries(scoredCategories.filter((c) => c.available).map((c) => [c.name, c.score])),
    findings: scoredCategories.flatMap((c) => c.findings.map((f) => ({ ...f, category: c.name }))),
    source: "llm_live",
    volumeFactor: sizeFactor,
    base: scoredCategories,
    changeType: changeType?.type ?? null,
    rejected,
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
    message: `Post this score as a comment on ${change}?`,
    initialValue: false,
  });
  if (isCancel(shouldPost)) return cancelled(db);

  if (shouldPost) {
    const trend = computeAuthorTrend(db, { host: client.host, username: mr.authorUsername });
    // Same comment CI writes: keep CI's re-review state in it, or the next push restarts at round 1.
    const ciState = readState(await client.getOwnPrScoreNote(pid, opts.mrIid).catch(() => null));
    await client.upsertPrScoreNote(
      pid,
      opts.mrIid,
      withState(renderComment({
        finalScore,
        pass,
        gate: rubric.gate,
        threshold: rubric.threshold,
        truncatedDiff: diffTruncated,
        omittedFiles: diffOmittedFiles,
        categories: scoredCategories,
        projectWebUrl: project.webUrl,
        forge: client.type,
        changeType: changeType ? describeChangeType(changeType.type, changeType.reason) : undefined,
        sha: mr.sha,
        trend: { recentScores: trend.recentScores, weakestCategory: null },
        record: {
          projectId: pid,
          mrIid: opts.mrIid,
          sha: mr.sha,
          scoredAt: new Date().toISOString(),
          finalScore,
          categoryScores: Object.fromEntries(scoredCategories.map((c) => [c.name, c.score])),
          topFindings: scoredCategories.flatMap((c) => c.findings.map((f) => f.issue)).slice(0, 5),
        },
        zones: zoneReport,
        risk,
        verification: verifySummary,
      }), ciState),
    );
    log.success(`Posted to ${client.host}.`);

    const findingsWithFile = scoredCategories.flatMap((c) =>
      c.findings.filter((f) => f.file && f.line != null).map((f) => ({ ...f, category: c.name })),
    );
    if (findingsWithFile.length > 0 && diffText === undefined) {
      // Cached-session resume skipped the diff fetch entirely this run, but posting still
      // needs the raw diff to work out each finding's old_line/new_line (see below).
      diffText = (await fetchDiff(client, pid, mr, project.pathWithNamespace, rubric.max_diff_bytes)).text;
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
        `**[${finding.severity}/${finding.category}] Yolont finding**`,
        "",
        finding.issue,
        finding.suggestion ? `\n_Suggestion: ${finding.suggestion}_` : "",
        "",
        "<sub>Reply here to explain or say you've fixed it — future reviews will use it as context.</sub>",
      ].join("\n");
      try {
        const { discussionId, noteId } = await client.postFindingDiscussion(pid, opts.mrIid, body, {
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
    message: `Add the '${PR_SCORE_LABEL}' label to ${change}?`,
    initialValue: Boolean(shouldPost),
  });
  if (isCancel(shouldLabel)) return cancelled(db);
  if (shouldLabel && (await client.markReviewed(pid, opts.mrIid))) log.success(`Labeled '${PR_SCORE_LABEL}'.`);

  clearSession(pid, opts.mrIid, mr.sha);
  await sendToTeam(db, client.host, project.pathWithNamespace);
  outro("Done.");
  db.close();
}

const CANCEL = Symbol("cancel");

/** The suggested type first (Enter keeps it), the others, or none. */
async function pickChangeType(guess: ChangeTypeGuess | null, hint: string): Promise<{ type: ChangeType; reason: string } | null | typeof CANCEL> {
  const picked = await select({
    message: guess ? `Change type — suggested: ${CHANGE_TYPE_LABELS[guess.type]} (${guess.from === "hint" ? guess.reason : `LLM: ${guess.reason}`})` : "Change type (no suggestion)",
    options: [
      ...(guess ? [{ value: guess.type, label: `${CHANGE_TYPE_LABELS[guess.type]} (suggested)`, hint }] : []),
      ...CHANGE_TYPES.filter((t) => t !== guess?.type).map((t) => ({ value: t, label: CHANGE_TYPE_LABELS[t] })),
      { value: "none", label: "No type" },
    ],
    initialValue: guess?.type ?? "none",
  });
  if (isCancel(picked)) return CANCEL;
  if (picked === "none") return null;
  return { type: picked as ChangeType, reason: picked === guess?.type ? guess.reason : "set by the reviewer" };
}

/** A shared project's review goes to its team data repo right away; failing only warns (the next sync retries). */
async function sendToTeam(db: ReturnType<typeof openDb>, host: string, path: string): Promise<void> {
  const source = sourceFor(host, path);
  if (!source?.autoSync) return;
  const s = spinner();
  s.start(`Sending to team data ${source.name}`);
  try {
    const r = await syncSource(db, source);
    s.stop(`Team data ${source.name}: sent ${r.sent}, got ${r.imported}`);
  } catch (err) {
    s.error(`Team data ${source.name}: not sent (kept here; the next sync tries again)`);
    log.warn((err as Error).message);
  }
}

/**
 * Local `git diff` is complete (the forge diff APIs truncate big files), but it's only the
 * right diff when cwd is a checkout of *this* project with the MR/PR head checked out —
 * `review <URL>` from any other directory would otherwise score an unrelated diff.
 */
async function fetchDiff(client: ForgeClient, pid: ProjectRef, mr: { iid: number; sha: string; targetBranch: string }, pathWithNamespace: string, maxDiffBytes: number): Promise<DiffResult> {
  if (isCheckoutOf(pathWithNamespace, mr.sha)) {
    try {
      return await getMrDiff({ targetBranch: mr.targetBranch, baseSha: process.env.CI_MERGE_REQUEST_DIFF_BASE_SHA }, maxDiffBytes);
    } catch {
      /* fall back to the API */
    }
  }
  return truncateDiff(await client.getMrDiffText(pid, mr.iid), maxDiffBytes);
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
  console.log(pc.bold("Zones touched:"));
  for (const { zone, files, viaImport } of report.hits) {
    const verdict = report.verdicts.find((v) => v.zone_id === zone.id);
    console.log(`  ${LEVEL_COLOR[zone.level](pc.bold(`[${zone.level}]`))} ${zone.id}${verdict ? ` — impact ${verdict.impact}: ${stripStrayTags(verdict.verdict)}` : ""}`);
    console.log(pc.dim(`    ${files.map((f) => (viaImport?.includes(f) ? `${f} (via import)` : f)).join(", ")}`));
  }
  console.log("");
}

function cancelled(db: ReturnType<typeof openDb>): void {
  outro("Review stopped.");
  db.close();
}

function printRisk(risk: RiskAssessment): void {
  const color = { low: pc.green, medium: pc.yellow, high: pc.red }[risk.tier];
  const humans = risk.requiredApprovals === 0 ? "no human approval needed" : `recommend ${risk.requiredApprovals} human approval(s)`;
  log.info(`Risk: ${color(pc.bold(risk.tier.toUpperCase()))} · ${humans} · suggested depth ${risk.depth}${risk.reasons.map((r) => pc.dim(`\n  - ${r}`)).join("")}`);
}
