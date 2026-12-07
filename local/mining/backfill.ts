import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { scanDiffForSecrets } from "../../src/checks/secrets.js";
import { runDeterministicChecks } from "../../src/checks/runner.js";
import { truncateDiff } from "../../src/git.js";
import type { ForgeClient, ProjectMrSummary, ProjectRef } from "../../src/forge/types.js";
import { createLlmProvider, withRetry, type ReviewCategorySpec } from "../../src/llm/index.js";
import { loadRubric } from "../../src/rubric/loader.js";
import { computeFinalScore, volumeFactor } from "../../src/scoring/engine.js";
import { DEFAULT_CATEGORY_DESCRIPTIONS, resolveCategory, type LlmOutcome } from "../../src/scoring/resolve.js";
import { keepKnownVerdicts, loadZoneGraph, loadZones, matchZones, type Zone, type ZoneGraph, type ZoneReport } from "../../src/zones/zones.js";
import { resolveProjectFiles } from "../conventions/resolve.js";
import { openDb } from "../db/client.js";
import { hasLiveScore, upsertHumanComment, markDiscussionsMined, upsertMergeRequest, upsertProject, upsertScore, upsertZoneHits } from "../db/repo.js";
import { DEFAULT_CONVENTIONS_PATH } from "../paths.js";

export interface BackfillOptions {
  forge: ForgeClient;
  project: ProjectRef;
  maxMrs?: number;
  withLlm?: boolean;
  /** Match every MR's changed files to the project's zones (one diff fetch per MR, no LLM). */
  zones?: boolean;
  rubricPath?: string;
  conventionsPath?: string;
}

/**
 * Bulk-scans a project's merged MRs. Default (no withLlm): mines real human review
 * comments only — GitLab-API-only, no LLM cost, resumable (a merge_request's
 * mined_discussions_at is only set once discussions are actually fetched, so a rerun
 * skips already-mined MRs). This is the "scan once, gather historical data" step.
 */
export async function runBackfill(opts: BackfillOptions): Promise<void> {
  const db = openDb();
  const client = opts.forge;

  const me = await client.getCurrentUser();
  const project = await client.getProject(opts.project);
  const dbProjectId = upsertProject(db, { ...project, host: client.host });

  const projectFiles = resolveProjectFiles(client.host, project.pathWithNamespace);
  const conventionsPath = opts.conventionsPath ?? projectFiles.conventions ?? DEFAULT_CONVENTIONS_PATH;
  // project: the numeric id from here on, so API calls don't re-resolve a path.
  opts = { ...opts, project: project.id, conventionsPath, rubricPath: opts.rubricPath ?? projectFiles.rubric };

  // --zones requires the file; --with-llm picks zones up whenever the project has one.
  const zonesPath = projectFiles.zones;
  const zones = (opts.zones || opts.withLlm) && zonesPath ? loadZones(zonesPath) : null;
  if (opts.zones && !zones) throw new Error(`--zones: no zones.yaml in .yolont/ or ${projectFiles.dir}`);
  // ponytail: today's graph applied to old MRs — files imported by red code now may not have been then. Fine for a heatmap.
  const graph = zones && projectFiles.zonesGraph ? loadZoneGraph(projectFiles.zonesGraph) : null;

  const maxMrs = opts.maxMrs ?? 1000;
  const maxPages = Math.max(1, Math.ceil(maxMrs / 100));
  const mrs = (await client.listProjectMergeRequests(opts.project, { state: "merged", maxPages })).slice(0, maxMrs);

  console.log(`[backfill] project ${project.pathWithNamespace}: found ${mrs.length} merged MR(s) (cap ${maxMrs}). Conventions: ${conventionsPath}`);

  let mined = 0;
  let alreadyMined = 0;
  let scored = 0;
  let zoneMatched = 0;

  for (const mr of mrs) {
    const row = upsertMergeRequest(db, {
      projectId: dbProjectId,
      mrIid: mr.iid,
      authorUsername: mr.authorUsername,
      sha: mr.sha,
      title: mr.title,
      mergedAt: mr.mergedAt,
      source: "backfill",
    });

    if (row.mined_discussions_at) {
      alreadyMined++;
    } else {
      const comments = await client.listMrDiscussions(opts.project, mr.iid);
      for (const comment of comments) {
        if (comment.authorUsername === me.username) continue; // exclude the pr-score bot's own notes
        upsertHumanComment(db, {
          mergeRequestId: row.id,
          noteId: comment.id,
          authorUsername: comment.authorUsername,
          body: comment.body,
          file: comment.file,
          line: comment.line,
          createdAt: comment.createdAt,
        });
      }
      markDiscussionsMined(db, row.id);
      mined++;
    }

    // Historical replay uses only the YAML zones: danger-zone tags/votes are later human
    // knowledge, same reason author memory isn't replayed (see scoreMrForBackfill).
    const zonesForMr = zones && !hasLiveScore(db, row.id) ? zones : null;
    if (opts.withLlm) {
      const result = await scoreMrForBackfill(db, client, opts, mr, row.id, zonesForMr, graph);
      if (result.scored) scored++;
      if (result.zoneMatched) zoneMatched++;
    } else if (zonesForMr) {
      try {
        const files = truncateDiff(await client.getMrDiffText(opts.project, mr.iid), Infinity).files;
        upsertZoneHits(db, row.id, { zones: zonesForMr, hits: matchZones(zonesForMr, files, graph), verdicts: [] });
        zoneMatched++;
      } catch (err) {
        console.error(`[backfill] MR !${mr.iid}: zone matching failed: ${(err as Error).message}`);
      }
    }
  }

  console.log(
    `[backfill] done. Mined discussions for ${mined} MR(s), ${alreadyMined} already mined.` +
      (opts.withLlm ? ` Scored ${scored}/${mrs.length} via LLM.` : "") +
      (zones ? ` Zone-matched ${zoneMatched} MR(s) (MRs reviewed live keep their own zones).` : ""),
  );
  db.close();
}

async function scoreMrForBackfill(
  db: DatabaseSync,
  client: ForgeClient,
  opts: BackfillOptions,
  mr: ProjectMrSummary,
  mergeRequestId: number,
  zones: Zone[] | null,
  graph: ZoneGraph | null,
): Promise<{ scored: boolean; zoneMatched: boolean }> {
  let zoneReport: ZoneReport | undefined;
  try {
    const rubric = loadRubric(opts.rubricPath!);
    const diffText = await client.getMrDiffText(opts.project, mr.iid);
    const diff = truncateDiff(diffText, rubric.max_diff_bytes);

    // Matched (and stored) before the secrets gate — file paths alone are safe to record
    // even when the diff itself must never reach the LLM.
    if (zones) {
      zoneReport = { zones, hits: matchZones(zones, diff.files, graph), verdicts: [] };
      upsertZoneHits(db, mergeRequestId, zoneReport);
    }

    const secretsResult = await scanDiffForSecrets(diff.text);
    if (secretsResult.scannerFailed || secretsResult.findings.length > 0) {
      console.log(`[backfill] MR !${mr.iid}: skipping LLM score (secrets check ${secretsResult.scannerFailed ? "failed to run" : "flagged a hit"}).`);
      return { scored: false, zoneMatched: Boolean(zoneReport) };
    }

    // Historical replay has no live pipeline to consume job/coverage/test-report data
    // from — those categories are honestly scored "excluded, no data", not faked.
    const detResults = runDeterministicChecks(rubric.categories, {
      diffText: diff.text,
      maxLines: rubric.max_lines,
      jobs: [],
      testReportSummary: null,
    });

    const llmCategories = rubric.categories.filter((c) => c.type === "llm" || c.type === "hybrid");
    let llmOutcome: LlmOutcome;
    if (llmCategories.length === 0) {
      llmOutcome = { status: "ok", categories: new Map() };
    } else {
      const provider = createLlmProvider(process.env);
      const conventions = await readFile(opts.conventionsPath ?? DEFAULT_CONVENTIONS_PATH, "utf8").catch(
        () => "(no CONVENTIONS.md found)",
      );
      const categorySpecs: ReviewCategorySpec[] = llmCategories.map((c) => ({
        name: c.name,
        description: c.description ?? DEFAULT_CATEGORY_DESCRIPTIONS[c.name] ?? "Review this category based on the team conventions above.",
      }));
      try {
        const response = await withRetry(() =>
          provider.review({
            diff: diff.text,
            truncated: diff.truncated,
            conventions,
            categories: categorySpecs,
            // Chronological memory bootstrap during a bulk backfill is deliberately not
            // attempted here — it entangles correctness with MR processing order. The
            // interactive `review` command is where local-DB memory feeds back in.
            authorHistorySummary: "Historical backfill — no author memory applied.",
            zones: zoneReport?.hits,
          }),
        );
        if (zoneReport) {
          upsertZoneHits(db, mergeRequestId, { ...zoneReport, verdicts: keepKnownVerdicts(response.zone_verdicts, zoneReport.hits) });
        }
        const categoryMap = new Map(response.categories.map((c) => [c.category, { findings: c.findings, summary: c.summary }]));
        llmOutcome = { status: "ok", categories: categoryMap };
      } catch (err) {
        llmOutcome = { status: "error", reason: (err as Error).message };
      }
    }

    const sizeFactor = volumeFactor(diff.stats, rubric.volume_scaling);
    const categoryResults = rubric.categories.map((category) =>
      resolveCategory(category, detResults, llmOutcome, rubric.severity_penalties, sizeFactor),
    );
    const { finalScore, categories: scoredCategories } = computeFinalScore(categoryResults, rubric.threshold);

    upsertScore(db, {
      mergeRequestId,
      scoredAt: new Date().toISOString(),
      finalScore,
      categoryScores: Object.fromEntries(scoredCategories.map((c) => [c.name, c.score])),
      findings: scoredCategories.flatMap((c) => c.findings.map((f) => ({ ...f, category: c.name }))),
      source: "llm_backfill",
      volumeFactor: sizeFactor,
      base: scoredCategories,
      modelUsed: process.env.ANTHROPIC_MODEL ?? process.env.OPENCODE_ZEN_MODEL ?? process.env.OLLAMA_MODEL,
    });

    console.log(`[backfill] MR !${mr.iid}: scored ${finalScore}/100.`);
    return { scored: true, zoneMatched: Boolean(zoneReport) };
  } catch (err) {
    console.error(`[backfill] MR !${mr.iid}: scoring failed: ${(err as Error).message}`);
    return { scored: false, zoneMatched: Boolean(zoneReport) };
  }
}
