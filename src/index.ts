import { existsSync } from "node:fs";
import { describeChangeType, guessForSteer, hintFromMr, parseChangeTypeMode, type ChangeTypeGuess } from "./changeType.js";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { scanDiffForSecrets } from "./checks/secrets.js";
import { runDeterministicChecks } from "./checks/runner.js";
import { DiffError, getMrDiff, isInsideGitWorkTree, truncateDiff } from "./git.js";
import { detectCi } from "./ci.js";
import { createForge } from "./forge/index.js";
import { evaluateSkipRules } from "./forge/skipRules.js";
import { rebuildAuthorHistoryFromGitlab } from "./history/rebuild.js";
import { MinioHistoryStore } from "./history/minioStore.js";
import { appendHistoryRecord, computeTrend, summarizeHistoryForPrompt } from "./history/summarize.js";
import type { AuthorHistory, AuthorHistoryRecord } from "./history/types.js";
import { createLlmProvider, filterNoiseWithJev, LlmParseError, resolveVerification, verifyFindings, withRetry, type ReviewCategorySpec, type VerifyResult } from "./llm/index.js";
import { loadRubric, RubricError } from "./rubric/loader.js";
import { memoryFile, memoryNotesForPrompt, memoryProjectDir } from "./memoryRepo.js";
import { buildState, carriedOutcome, planReview, readState, tagRound, withState, type ReviewState } from "./rereview.js";
import { computeFinalScore, volumeFactor } from "./scoring/engine.js";
import { DEFAULT_CATEGORY_DESCRIPTIONS, resolveCategory, type LlmOutcome } from "./scoring/resolve.js";
import type { CategoryResult } from "./scoring/types.js";
import { assessRisk, deepVoters, loadPolicy, narrowForDepth, writeRiskOutputs, type Policy, type RiskAssessment } from "./risk.js";
import { keepKnownVerdicts, loadZoneGraph, loadZones, matchZones, type ZoneReport } from "./zones/zones.js";
import {
  renderComment,
  renderErrorComment,
  renderFastFailComment,
  renderSecretsBlockedComment,
  renderSecretsScanFailedComment,
  renderSkippedComment,
} from "./comment/render.js";

async function main(): Promise<number> {
  const env = process.env;

  const detected = detectCi(env);
  if (!detected.ok) {
    console.log(`[yolont] ${detected.reason}`);
    return 0;
  }
  const { project: projectId, mrIid, pipelineId, baseSha, apiDiffOnly, projectWebUrl } = detected.ctx;
  const forge = createForge(detected.ctx.forge);
  const mr = await forge.getMergeRequest(projectId, mrIid);

  // A team memory repo the job checked out (YOLONT_MEMORY_DIR): its conventions, zones and rubric
  // for this project, and its corrections and insights for the prompt. Read-only.
  const memoryDir = env.YOLONT_MEMORY_DIR || null;
  let memory: { dir: string; projectDir: string; path: string } | null = null;
  if (memoryDir) {
    if (!existsSync(memoryDir)) {
      console.warn(`[yolont] YOLONT_MEMORY_DIR=${memoryDir} doesn't exist — did the memory repo checkout run? Continuing without it.`);
    } else {
      try {
        const path = typeof projectId === "string" ? projectId : (await forge.getProject(projectId)).pathWithNamespace;
        const projectDir = memoryProjectDir(memoryDir, detected.ctx.forge.host, path);
        memory = { dir: memoryDir, projectDir, path };
        if (!existsSync(projectDir)) console.warn(`[yolont] The memory repo has no folder for this project (expected ${projectDir}). Run \`yolont source use\` for it and sync.`);
        else console.log(`[yolont] Using the memory repo at ${projectDir}.`);
      } catch (err) {
        console.warn(`[yolont] Memory repo skipped: ${(err as Error).message}`);
      }
    }
  }
  const fromMemory = (name: string) => (memory ? memoryFile(memory.projectDir, name) : null);

  // .yolont/ is the current layout; the .pr-reviewer/ + CONVENTIONS.md names still work for older repos.
  // Then the memory repo (same order as local reviews: the repo's own .yolont/ wins). Last resort:
  // the built-ins shipped next to the bundle (/opt/yolont/ in the image, the repo root for a
  // `node dist/index.js` dry run), so a repo without .yolont/ still gets reviewed.
  const firstExisting = (...paths: (string | null)[]) => paths.find((p): p is string => !!p && existsSync(p)) ?? paths[0]!;
  const builtin = (inImage: string, inRepo: string) => [fileURLToPath(new URL(inImage, import.meta.url)), fileURLToPath(new URL(inRepo, import.meta.url))];
  const rubricPath = env.RUBRIC_PATH ?? firstExisting(".yolont/rubric.yml", ".ethos/rubric.yml", ".pr-reviewer/rubric.yml", fromMemory("rubric.yml"), ...builtin("rubric.yml", "../.pr-reviewer/rubric.yml"));
  const conventionsPath = env.CONVENTIONS_PATH ?? firstExisting(".yolont/conventions.md", ".ethos/conventions.md", "CONVENTIONS.md", fromMemory("conventions.md"), ...builtin("conventions.md", "../conventions/default.md"));
  const zonesPath = env.ZONES_PATH ?? firstExisting(".yolont/zones.yaml", ".ethos/zones.yaml", ".pr-reviewer/zones.yml", fromMemory("zones.yaml"));
  const zonesGraphPath = env.ZONES_GRAPH_PATH ?? firstExisting(".yolont/zones.graph.json", ".ethos/zones.graph.json", ".pr-reviewer/zones.graph.json", fromMemory("zones.graph.json"));
  const policyPath = env.POLICY_PATH ?? firstExisting(".yolont/policy.yml", fromMemory("policy.yml"));

  let rubric;
  try {
    rubric = loadRubric(rubricPath);
  } catch (err) {
    if (err instanceof RubricError) {
      await forge.upsertPrScoreNote(projectId, mrIid, renderErrorComment("rubric", err.message));
      console.error(`[yolont] ${err.message}`);
      return 1;
    }
    throw err;
  }

  // Re-review state lives in our own score comment. Every comment written from here on carries it,
  // errors and skips too, so a broken build or an LLM outage doesn't reset the round count.
  const rr = rubric.rereview;
  let prior: ReviewState | null = null;
  if (rr.enabled) {
    try {
      prior = readState(await forge.getOwnPrScoreNote(projectId, mrIid));
    } catch (err) {
      console.warn(`[yolont] Could not read the previous review state (${(err as Error).message}) — treating this as round 1.`);
    }
  }
  let nextState = prior;
  const post = (body: string) => forge.upsertPrScoreNote(projectId, mrIid, withState(body, nextState));
  const plan = rr.enabled ? planReview({ cfg: rr, prior, headSha: mr.sha, labels: mr.labels, force: env.YOLONT_FORCE_REREVIEW === "1" }) : null;

  const skip = evaluateSkipRules(mr);
  if (skip.skip) {
    await post(renderSkippedComment(skip.reason ?? "Skipped."));
    console.log(`[yolont] ${skip.reason}`);
    return 0;
  }

  let diff;
  try {
    // Only attempt local git if cwd actually looks like a checkout — running this tool
    // ad-hoc against a project you haven't cloned (or from the tool's own directory
    // instead of the target repo's) should go straight to the API fallback instead of
    // failing on "not a git repository".
    if (apiDiffOnly) throw new DiffError("checkout is the base branch (pull_request_target)");
    if (await isInsideGitWorkTree()) {
      diff = await getMrDiff({ targetBranch: mr.targetBranch, baseSha }, rubric.max_diff_bytes);
    } else {
      throw new DiffError("cwd is not a git checkout");
    }
  } catch (localErr) {
    try {
      const text = await forge.getMrDiffText(projectId, mrIid);
      diff = truncateDiff(text, rubric.max_diff_bytes);
      console.log(`[yolont] Using the ${forge.type === "github" ? "GitHub" : "GitLab"} API diff (${(localErr as Error).message}).`);
    } catch (apiErr) {
      const message = `local: ${(localErr as Error).message}; API: ${(apiErr as Error).message}`;
      await post(renderErrorComment("diff", message));
      console.error(`[yolont] ${message}`);
      return 1;
    }
  }

  // Secrets are checked before anything else touches the forge API — a hit means an
  // immediate fail-closed return with no jobs/history/LLM cost spent on a blocked MR.
  const secretsResult = await scanDiffForSecrets(diff.text);
  if (secretsResult.scannerFailed) {
    // Our tooling broke, not the developer's diff — stay informational (exit 0) so a
    // missing/broken gitleaks layer in the image doesn't fail every MR in the repo.
    // The LLM is still skipped out of caution (never send an unscanned diff externally).
    await post(renderSecretsScanFailedComment(secretsResult.scannerError ?? "unknown error"));
    console.error(`[yolont] gitleaks could not run: ${secretsResult.scannerError}`);
    return 0;
  }
  if (secretsResult.findings.length > 0) {
    await post(renderSecretsBlockedComment(secretsResult.findings));
    console.error(`[yolont] Secrets detected (${secretsResult.findings.length}) — failing closed.`);
    return 1;
  }

  const [jobs, testReportSummary] = await Promise.all([
    forge.listPipelineJobs(projectId, pipelineId),
    forge.getTestReportSummary(projectId, pipelineId),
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
  // avoids a second forge API scan on a resource-thin runner.
  const minio = createMinioStoreIfConfigured(env);
  const cachedHistory = minio ? await minio.get(mr.authorUsername) : null;
  const history: AuthorHistory = cachedHistory ?? (await rebuildAuthorHistoryFromGitlab(forge, mr.authorUsername, 20, projectId));

  // Zones are informational and never gate anything — a broken zones file is logged, not fatal.
  let zoneReport: ZoneReport | undefined;
  try {
    const zones = loadZones(zonesPath);
    if (zones) zoneReport = { zones, hits: matchZones(zones, diff.files, loadZoneGraph(zonesGraphPath)), verdicts: [] };
    else console.log(`[yolont] No zones file at ${zonesPath} — zones off.`);
  } catch (err) {
    console.error(`[yolont] ${(err as Error).message} — continuing without zones.`);
  }

  // Risk tier (.yolont/policy.yml). `mode: steer` + quick depth narrows the LLM categories below.
  let risk: RiskAssessment | undefined;
  let policy: Policy | null = null;
  try {
    policy = loadPolicy(policyPath);
    // Generated files are left out of the review, not out of the tier: a "generated" header is the PR's to write.
    const zoneHits = [...(zoneReport?.hits ?? []), ...(zoneReport && diff.omittedFiles.length ? matchZones(zoneReport.zones, diff.omittedFiles) : [])];
    risk = assessRisk(policy, diff.text, { files: [...diff.files, ...diff.omittedFiles], lines: diff.stats.added + diff.stats.deleted, maxLines: rubric.max_lines, zoneHits, author: mr.authorUsername }) ?? undefined;
    if (risk) console.log(`[yolont] Risk: ${risk.tier} (${risk.reasons.join("; ") || "no risk signals"}).`);
  } catch (err) {
    console.error(`[yolont] ${(err as Error).message} — continuing without risk tiers.`);
  }

  const allLlmCategories = rubric.categories.filter((c) => c.type === "llm" || c.type === "hybrid");
  let llmCategories = allLlmCategories;
  let notRequested: Set<string> | undefined;
  try {
    ({ categories: llmCategories, notRequested } = narrowForDepth(policy, risk, allLlmCategories));
    if (notRequested) console.log(`[yolont] Quick review (risk ${risk!.tier}): ${llmCategories.map((c) => c.name).join(", ") || "no LLM call"}; not reviewed: ${[...notRequested].join(", ")}.`);
  } catch (err) {
    console.error(`[yolont] ${(err as Error).message}`);
    if (risk) risk.mode = "report"; // reviewed everything: show the depth as a suggestion only
  }
  if (risk) writeRiskOutputs(risk, env);
  const verification = resolveVerification(rubric.verification, env.YOLONT_VERIFY, deepVoters(policy, risk));
  let verified: VerifyResult | undefined;
  let llmOutcome: LlmOutcome;
  // No one to confirm in CI: steer trusts the hints or the classifier; label asks the review call.
  const typeMode = parseChangeTypeMode(env.YOLONT_CHANGE_TYPE ?? env.ETHOS_CHANGE_TYPE);
  let changeType: ChangeTypeGuess | null = typeMode === "label" ? hintFromMr(mr) : null;

  if (buildBroken) {
    llmOutcome = { status: "skipped", reason: "build/lint job failed this pipeline" };
  } else if (llmCategories.length === 0) {
    llmOutcome = { status: "ok", categories: new Map(), ...(notRequested ? { notRequested } : {}) };
  } else if (plan?.mode === "carry" && prior) {
    const why = plan.reason === "cap" ? "carried: round cap reached" : "carried: same commit as the last review";
    console.log(`[yolont] Re-review: ${why} — no LLM call.`);
    llmOutcome = carriedOutcome(prior, allLlmCategories.map((c) => c.name), why);
  } else {
    try {
      const provider = createLlmProvider(env);
      const conventions = await readFile(conventionsPath, "utf8").catch(() => "(no CONVENTIONS.md found)");

      const categorySpecs: ReviewCategorySpec[] = llmCategories.map((c) => ({
        name: c.name,
        description: c.description ?? DEFAULT_CATEGORY_DESCRIPTIONS[c.name] ?? "Review this category based on the team conventions above.",
      }));

      // YOLONT_MEMORY_RECORDS=0: the memory repo's files only, none of its people data.
      let memoryNotes = "";
      try {
        if (memory && env.YOLONT_MEMORY_RECORDS !== "0") memoryNotes = memoryNotesForPrompt(memory.dir, detected.ctx.forge.host, memory.path, mr.authorUsername);
      } catch (err) {
        console.warn(`[yolont] Team memory skipped: ${(err as Error).message}`); // never cost the review its score
      }
      const authorHistorySummary = [summarizeHistoryForPrompt(history), memoryNotes].filter(Boolean).join("\n");
      if (typeMode === "steer") changeType = await guessForSteer((p) => provider.complete(p), mr, diff.text, diff.files);
      const response = await withRetry(() =>
        provider.review({
          diff: diff.text,
          truncated: diff.truncated,
          conventions,
          categories: categorySpecs,
          authorHistorySummary,
          zones: zoneReport?.hits,
          changeType: typeMode === "steer" ? changeType?.type : undefined,
          askChangeType: typeMode === "label" && !changeType,
          priorFindings: prior && prior.sha !== mr.sha ? prior.findings.filter((f) => !notRequested?.has(f.category)) : undefined,
        }),
      );
      if (zoneReport) zoneReport.verdicts = keepKnownVerdicts(response.zone_verdicts, zoneReport.hits);
      if (typeMode === "label" && !changeType && response.change_type) changeType = { ...response.change_type, from: "llm" };

      const requestedNames = new Set(categorySpecs.map((c) => c.name));
      for (const c of response.categories) {
        if (!requestedNames.has(c.category)) {
          // Defense in depth: the tool/format schema constrains `category` to an enum of
          // requested names, but that's a request-time hint, not a runtime guarantee for
          // every model — an unrecognized name here silently drops that category's score
          // in resolveLlmComponent, so it's worth a loud log even though we still proceed.
          console.error(`[yolont] LLM returned unrecognized category name '${c.category}' — its score will be dropped.`);
        }
      }

      let reviewed = response.categories;
      if (verification.enabled) {
        verified = await verifyFindings(reviewed, diff.text, verification, (p) => withRetry(() => provider.complete(p), { attempts: 2 }), { memory: authorHistorySummary });
        reviewed = verified.categories;
        console.log(`[yolont] Verification (${verification.voters} voter(s)): ${verified.unavailable ? `unavailable — ${verified.unavailable}` : `${verified.rejected.length} finding(s) dropped`}.`);
      }
      const filteredCategories = verification.use_jev === "off" ? reviewed : await filterNoiseWithJev(reviewed, diff.text, env, authorHistorySummary);
      const categoryMap = new Map(filteredCategories.map((c) => [c.category, { findings: c.findings, summary: c.summary }]));
      llmOutcome = { status: "ok", categories: categoryMap, ...(notRequested ? { notRequested } : {}) };
    } catch (err) {
      const reason = err instanceof LlmParseError ? err.message : (err as Error).message;
      console.error(`[yolont] LLM review failed: ${reason}`);
      llmOutcome = { status: "error", reason };
    }
  }

  // No score without a review. Scoring an LLM failure gave its categories 0 and the PR a bogus
  // near-zero score. Post the error instead, keep the previous re-review state, and fail the job
  // only when the rubric gates merges: with a gate, an LLM outage (or a diff crafted to break the
  // model's output) must not let a PR through.
  if (llmOutcome.status === "error") {
    await post(renderErrorComment("LLM review", `${llmOutcome.reason}\n\nNo score this run. Re-run the job once the LLM provider works.`));
    console.error(`[yolont] No score: the LLM review failed (${llmOutcome.reason}).`);
    return rubric.gate ? 1 : 0;
  }

  // A new round only counts once the LLM actually reviewed it: a broken build, an LLM error or a
  // quick review with no LLM categories keeps the old state. Skipped categories keep their findings.
  let fixed = 0;
  if (plan?.mode === "full" && llmOutcome.status === "ok" && !(notRequested && llmCategories.length === 0)) {
    const skipped = notRequested ?? new Set<string>();
    fixed = tagRound(llmOutcome.categories, prior, plan.round, diff.text, skipped, verified?.rejected).fixed;
    nextState = buildState(plan.round, mr.sha, llmOutcome.categories, { prior, skipped });
    if (plan.usedLabel) await forge.removeLabel(projectId, mrIid, rr.label);
  }

  const categoryResults: CategoryResult[] = rubric.categories.map((category) =>
    resolveCategory(
      category,
      detResults,
      llmOutcome,
      rubric.severity_penalties,
      volumeFactor(diff.stats, rubric.volume_scaling),
      rr.enabled ? rr.preexisting_penalty_factor : 1,
      verification.enabled ? verification.nit_penalty_factor : 1,
    ),
  );

  const { finalScore, pass, categories: scoredCategories } = computeFinalScore(categoryResults, rubric.threshold);

  // Fast-fail gets its own explanatory comment instead of a full score card.
  if (buildBroken) {
    await post(renderFastFailComment("A build/lint job failed on this pipeline."));
  }

  const record: AuthorHistoryRecord = {
    projectId,
    mrIid,
    sha: mr.sha,
    scoredAt: new Date().toISOString(),
    finalScore,
    // Unscored categories (a quick review, a missing job) aren't a 50 for the author.
    categoryScores: Object.fromEntries(scoredCategories.filter((c) => c.available).map((c) => [c.name, c.score])),
    topFindings: scoredCategories
      .flatMap((c) => c.findings.filter((f) => f.origin !== "pre-existing").map((f) => f.issue))
      .slice(0, 5),
  };

  if (!buildBroken) {
    const trend = computeTrend(history);

    await post(
      renderComment({
        finalScore,
        pass,
        gate: rubric.gate,
        threshold: rubric.threshold,
        truncatedDiff: diff.truncated,
        omittedFiles: diff.omittedFiles,
        categories: scoredCategories,
        projectWebUrl,
        sha: mr.sha,
        trend,
        record,
        zones: zoneReport,
        risk,
        verification: verified
          ? { dropped: verified.rejected.length, unavailable: verified.unavailable, nitHandling: verification.nit_handling, nitFactor: verification.nit_penalty_factor }
          : undefined,
        changeType: changeType ? describeChangeType(changeType.type, changeType.reason) : undefined,
        rereview:
          plan && llmOutcome.status === "ok" && nextState
            ? {
                round: nextState.round,
                maxRounds: rr.max_rounds,
                carried: plan.mode === "carry" ? plan.reason : undefined,
                label: rr.label,
                fixed,
                preexistingFactor: rr.preexisting_penalty_factor,
              }
            : undefined,
      }),
    );
    await forge.markReviewed(projectId, mrIid);

    if (minio) {
      await minio.put(mr.authorUsername, appendHistoryRecord(history, mr.authorUsername, record));
    }
  }

  console.log(`[yolont] Final score: ${finalScore}/100 (${pass ? "pass" : "fail"} vs threshold ${rubric.threshold})`);

  if (rubric.gate && !pass) return 1;
  return 0;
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

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`[yolont] Unexpected error: ${(err as Error).stack ?? err}`);
    process.exit(1);
  });
