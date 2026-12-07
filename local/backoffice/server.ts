import fastifyStatic from "@fastify/static";
import { describeSyncReplies, syncRepliesForMr } from "../review/syncReplies.js";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { INSTALL_ROOT } from "../paths.js";
import type { ForgeClient } from "../../src/forge/types.js";
import { loadConfig } from "../config/config.js";
import { openDb } from "../db/client.js";
import {
  addFindingTag,
  commentVolumeByAuthor,
  deleteCorrection,
  deleteFindingVote,
  deleteInsight,
  insertInsight,
  deleteMergeRequest,
  deleteScore,
  getMergeRequestById,
  listAuthorComments,
  listAuthorCorrections,
  listAuthorScores,
  listAuthors,
  listCommentsForMr,
  listCorrectionsForMr,
  listDangerTaggedFindings,
  listFindingsForMr,
  listInsights,
  listReviews,
  listScoresForMr,
  listZoneHitsForMr,
  listZoneHitsForProject,
  queryFindings,
  removeFindingTag,
  setZoneHitVote,
  updateCorrection,
  upsertFindingVote,
} from "../db/repo.js";
import { computeAuthorTrend } from "../memory/trend.js";
import { syncFindingDecision, type Vote } from "../review/syncDecision.js";
import { registerSettings } from "./settings.js";
import { describeReset, describeRun, displayUrl, insightSource, ownerOfProject, pendingToSend, projectOwners, resetSource, waitingForMerge, syncAll, type SourceRun } from "../sync/source.js";
import type { SourceConfig } from "../config/config.js";

const FINDING_TAGS = [
  "technical-debt",
  "security",
  "performance",
  "bug-risk",
  "breaking-change",
  "missing-tests",
  "style",
  "documentation",
  "duplication",
  "accessibility",
  "danger-zone",
] as const;

const WEB_DIST = join(INSTALL_ROOT, "local", "backoffice", "web", "dist");

export interface DashboardOptions {
  port?: number;
  /** Client for a finding's forge host — enables posting vote/tag decisions back to its thread. */
  forgeFor?: (host: string) => ForgeClient;
}

export interface PanelOptions extends DashboardOptions {
  db: DatabaseSync;
  /** Required on every /api request as `Authorization: Bearer <token>`. */
  token: string;
  port: number;
  /** Sync every auto-sync team data repo in the background once built (the real panel; not tests). */
  syncOnStart?: boolean;
}

/**
 * The panel app, not yet listening (tests use `inject`). Security, before any route:
 * - only Host 127.0.0.1:<port> / localhost:<port> (blocks DNS rebinding);
 * - every /api/* route needs the per-start token in a header (a cross-site form or <img>
 *   can't attach one, so no CSRF). Static files carry no data and stay open.
 */
export async function buildPanel(opts: PanelOptions): Promise<FastifyInstance> {
  const { db } = opts;
  const app = Fastify({ logger: false });
  const want = Buffer.from(opts.token);
  const hosts = new Set([`127.0.0.1:${opts.port}`, `localhost:${opts.port}`]);
  app.addHook("onRequest", async (req, reply) => {
    if (!hosts.has(req.headers.host ?? "")) return reply.code(403).send({ error: "Unexpected Host header" });
    // Decide on the route that matched, not the raw URL: the router percent-decodes, so
    // "/%61pi/reviews" reaches /api/reviews while the raw string doesn't start with "/api/".
    const route = req.routeOptions?.url;
    let decoded = req.url;
    try {
      decoded = decodeURIComponent(req.url.split("?")[0]!);
    } catch {
      /* malformed escapes: fall back to the raw path */
    }
    if (!route?.startsWith("/api/") && !decoded.toLowerCase().replace(/\/+/g, "/").startsWith("/api/")) return;
    const got = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    if (got.length !== want.length || !timingSafeEqual(got, want)) return reply.code(401).send({ error: "Open the panel with the URL printed in the terminal (it carries the access token)." });
  });

  const currentVote = (findingId: number): Vote =>
    (db.prepare(`SELECT vote FROM finding_votes WHERE finding_id = ?`).get(findingId) as { vote: Vote } | undefined)?.vote ?? null;

  /** DB change is already committed; `?sync=1` mirrors it to the finding's GitLab thread. */
  async function maybeSync(findingId: number, prevVote: Vote, sync: string | undefined) {
    if (sync !== "1") return { ok: true, synced: false };
    if (!opts.forgeFor) return { ok: true, synced: false, error: "No git host configured" };
    const result = await syncFindingDecision(db, opts.forgeFor, findingId, prevVote);
    if (result.error) console.error(`[dashboard] forge sync failed for finding ${findingId}: ${result.error}`);
    return { ok: true, ...result };
  }

  /**
   * The panel's memory repo filter: `?source=<team data repo>` or `_local` (not shared),
   * by the same project ownership rule reviews use for memory. Unset = everything, merged.
   */
  type Filter = { projectIds: number[]; has: (projectId: number | null) => boolean; owner: (key: string) => string | null; name: string };
  function sourceFilter(source: string | undefined, reply: FastifyReply): Filter | undefined | null {
    if (!source) return undefined;
    const name = source === "_local" ? null : source;
    if (name !== null && !(loadConfig().sources ?? []).some((s) => s.name === name)) {
      void reply.code(400).send({ error: `No team data repo named '${source}'` });
      return null;
    }
    const owner = projectOwners();
    const rows = db.prepare(`SELECT id FROM projects`).all() as { id: number }[];
    const projectIds = rows.map((r) => r.id).filter((id) => ownerOfProject(db, id, owner) === name);
    const set = new Set(projectIds);
    return { projectIds, has: (id) => id != null && set.has(id), owner, name: source };
  }

  // ---- memory repo sync: a button, plus once on start ----
  const lastRun = new Map<string, { at: string; summary: string; error: boolean }>();
  async function runTeamSync(sources: SourceConfig[]): Promise<SourceRun[]> {
    const runs = await syncAll(db, "sync", sources);
    for (const r of runs) {
      lastRun.set(r.name, { at: new Date().toISOString(), summary: describeRun(r), error: !!r.error });
      console[r.error ? "error" : "log"](`[panel] team data ${describeRun(r)}`);
    }
    return runs;
  }
  if (opts.syncOnStart) runTeamSync((loadConfig().sources ?? []).filter((s) => s.autoSync)).catch((err) => console.error(`[panel] team data sync failed: ${(err as Error).message}`));

  app.get("/api/sync", async () =>
    Promise.all(
      (loadConfig().sources ?? []).map(async (s) => ({ name: s.name, toSend: await pendingToSend(db, s).catch(() => null), waiting: await waitingForMerge(s).catch(() => 0), last: lastRun.get(s.name) ?? null })),
    ),
  );

  app.post<{ Querystring: { source?: string } }>("/api/sync", async (req, reply) => {
    const all = loadConfig().sources ?? [];
    const pick = req.query.source ? all.filter((s) => s.name === req.query.source) : all;
    if (req.query.source && pick.length === 0) return reply.code(400).send({ error: `No team data repo named '${req.query.source}'` });
    return (await runTeamSync(pick)).map((r) => ({ name: r.name, summary: describeRun(r), error: r.error ?? null }));
  });

  // Discards your unsent memory changes (and a waiting merge request's): the clone and your rows go back to main.
  app.post<{ Querystring: { source?: string } }>("/api/sync/reset", async (req, reply) => {
    const all = loadConfig().sources ?? [];
    const pick = req.query.source ? all.filter((s) => s.name === req.query.source) : all;
    if (req.query.source && pick.length === 0) return reply.code(400).send({ error: `No team data repo named '${req.query.source}'` });
    const out: { name: string; summary: string; error: string | null }[] = [];
    for (const s of pick) {
      try {
        const summary = describeReset(s.name, await resetSource(db, s));
        lastRun.set(s.name, { at: new Date().toISOString(), summary, error: false });
        out.push({ name: s.name, summary, error: null });
      } catch (err) {
        out.push({ name: s.name, summary: `${s.name}: not reset: ${(err as Error).message}`, error: (err as Error).message });
      }
    }
    return out;
  });

  app.get("/api/sources", async () => (loadConfig().sources ?? []).map((s) => ({ name: s.name, url: displayUrl(s.url) })));

  app.get<{ Querystring: { source?: string } }>("/api/authors", async (req, reply) => {
    const f = sourceFilter(req.query.source, reply);
    if (f === null) return reply;
    return listAuthors(db, f?.projectIds).map((author) => ({ ...author, trend: computeAuthorTrend(db, author) }));
  });

  // A person is (host, username), so the host is required: the same username on another host
  // is someone else.
  app.get<{ Params: { username: string }; Querystring: { host?: string; project?: string } }>(
    "/api/authors/:username",
    async (req, reply) => {
      if (!req.query.host) return reply.code(400).send({ error: "host is required" });
      const author = { host: req.query.host, username: req.params.username };
      const projectId = req.query.project ? Number(req.query.project) : undefined;
      const scores = listAuthorScores(db, author).map((s) => ({
        ...s,
        category_scores: JSON.parse(s.category_scores_json),
        findings: JSON.parse(s.findings_json),
      }));
      return {
        ...author,
        scores,
        corrections: listAuthorCorrections(db, author, 100, projectId),
        comments: listAuthorComments(db, author),
        insights: listInsights(db, { ...author, projectId }),
        trend: computeAuthorTrend(db, author),
      };
    },
  );

  app.get<{ Querystring: { author?: string; host?: string; project?: string; source?: string } }>("/api/insights", async (req, reply) => {
    const { author, host, project } = req.query;
    const f = sourceFilter(req.query.source, reply);
    if (f === null) return reply;
    const rows = listInsights(db, { username: author, host, projectId: project ? Number(project) : undefined });
    const want = f && (f.name === "_local" ? null : f.name);
    return f ? rows.filter((i) => insightSource(db, i, f.owner) === want) : rows;
  });

  app.get<{ Querystring: { source?: string } }>("/api/projects", async (req, reply) => {
    const f = sourceFilter(req.query.source, reply);
    if (f === null) return reply;
    const owner = f?.owner ?? projectOwners();
    const rows = db.prepare("SELECT id, path_with_namespace, name, forge_host FROM projects ORDER BY path_with_namespace, forge_host").all() as { id: number }[];
    return rows.filter((p) => !f || f.has(p.id)).map((p) => ({ ...p, source: ownerOfProject(db, p.id, owner) }));
  });

  app.get<{ Querystring: { source?: string } }>("/api/comment-volume", async (req, reply) => {
    const f = sourceFilter(req.query.source, reply);
    if (f === null) return reply;
    return commentVolumeByAuthor(db, f?.projectIds);
  });

  app.get<{ Querystring: { source?: string } }>("/api/reviews", async (req, reply) => {
    const f = sourceFilter(req.query.source, reply);
    if (f === null) return reply;
    const rows = listReviews(db);
    return f ? rows.filter((r) => f.has(r.project_id)) : rows;
  });

  app.get<{ Params: { id: string } }>("/api/reviews/:id", async (req, reply) => {
    const mergeRequestId = Number(req.params.id);
    const mr = getMergeRequestById(db, mergeRequestId);
    if (!mr) return reply.code(404).send({ error: "not found" });
    return {
      mr,
      scores: listScoresForMr(db, mergeRequestId).map(({ rejected_json, ...s }) => ({
        ...s,
        category_scores: JSON.parse(s.category_scores_json),
        findings: JSON.parse(s.findings_json),
        rejected: rejected_json ? JSON.parse(rejected_json) : [],
      })),
      corrections: listCorrectionsForMr(db, mergeRequestId),
      comments: listCommentsForMr(db, mergeRequestId),
      findings: listFindingsForMr(db, mergeRequestId),
      zoneHits: listZoneHitsForMr(db, mergeRequestId),
    };
  });

  /** Gets the authors' new and edited replies on this review's posted finding threads. */
  app.post<{ Params: { id: string } }>("/api/reviews/:id/sync-replies", async (req, reply) => {
    const mr = getMergeRequestById(db, Number(req.params.id));
    if (!mr) return reply.code(404).send({ error: "not found" });
    const project = db.prepare(`SELECT forge_host, forge_project_id FROM projects WHERE id = ?`).get(mr.project_id) as
      | { forge_host: string | null; forge_project_id: string | null }
      | undefined;
    if (!project?.forge_host || !project.forge_project_id) return reply.code(400).send({ error: "This review's git host isn't known, so replies can't be fetched." });
    if (!opts.forgeFor) return reply.code(400).send({ error: "No git host configured" });
    try {
      const ref = /^\d+$/.test(project.forge_project_id) ? Number(project.forge_project_id) : project.forge_project_id;
      const result = await syncRepliesForMr(db, opts.forgeFor(project.forge_host), ref, mr.mr_iid, mr.id);
      return { ...result, summary: describeSyncReplies(result) };
    } catch (err) {
      return reply.code(502).send({ error: `Couldn't get replies from ${project.forge_host}: ${(err as Error).message}` });
    }
  });

  app.get<{ Querystring: { project?: string } }>("/api/zones", async (req, reply) => {
    const projectId = Number(req.query.project);
    if (!projectId) return reply.code(400).send({ error: "project is required" });
    return { hits: listZoneHitsForProject(db, projectId), flagged: listDangerTaggedFindings(db, projectId) };
  });

  app.post<{ Params: { id: string }; Body: { vote: "up" | "down"; note?: string } }>("/api/zone-hits/:id/vote", async (req, reply) => {
    const { vote, note } = req.body;
    if (vote !== "up" && vote !== "down") return reply.code(400).send({ error: "vote must be 'up' or 'down'" });
    setZoneHitVote(db, Number(req.params.id), vote, note?.trim() || null);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/zone-hits/:id/vote", async (req) => {
    setZoneHitVote(db, Number(req.params.id), null, null);
    return { ok: true };
  });

  app.get<{ Querystring: { project?: string; author?: string; authorHost?: string; tag?: string; source?: string } }>("/api/findings", async (req, reply) => {
    const { project, author, authorHost, tag } = req.query;
    if (author && !authorHost) return reply.code(400).send({ error: "authorHost is required with author" });
    const f = sourceFilter(req.query.source, reply);
    if (f === null) return reply;
    const rows = queryFindings(db, { projectId: project ? Number(project) : undefined, author: author && authorHost ? { host: authorHost, username: author } : undefined, tag });
    return f ? rows.filter((r) => f.has(r.project_id)) : rows;
  });

  app.post<{
    Params: { id: string };
    Querystring: { sync?: string };
    Body: { vote: "up" | "down"; note: string; adjustScore: boolean; category?: string | null; correctedScore?: number };
  }>("/api/findings/:id/vote", async (req, reply) => {
    const { vote, note, adjustScore, category, correctedScore } = req.body;
    if (vote !== "up" && vote !== "down") return reply.code(400).send({ error: "vote must be 'up' or 'down'" });
    if (!note || !note.trim()) return reply.code(400).send({ error: "note is required" });
    const id = Number(req.params.id);
    const prev = currentVote(id);
    upsertFindingVote(db, id, { vote, note: note.trim(), adjustScore, category, correctedScore });
    return maybeSync(id, prev, req.query.sync);
  });

  app.delete<{ Params: { id: string }; Querystring: { sync?: string } }>("/api/findings/:id/vote", async (req) => {
    const id = Number(req.params.id);
    const prev = currentVote(id);
    deleteFindingVote(db, id);
    return maybeSync(id, prev, req.query.sync);
  });

  app.post<{ Params: { id: string }; Querystring: { sync?: string }; Body: { tag: string } }>("/api/findings/:id/tags", async (req, reply) => {
    const { tag } = req.body;
    if (!(FINDING_TAGS as readonly string[]).includes(tag)) return reply.code(400).send({ error: "invalid tag" });
    const id = Number(req.params.id);
    addFindingTag(db, id, tag);
    return maybeSync(id, currentVote(id), req.query.sync);
  });

  app.delete<{ Params: { id: string; tag: string }; Querystring: { sync?: string } }>("/api/findings/:id/tags/:tag", async (req) => {
    const id = Number(req.params.id);
    removeFindingTag(db, id, req.params.tag);
    return maybeSync(id, currentVote(id), req.query.sync);
  });

  /** Retry after a failed sync. prevVote = current: re-resolves on 👎, never reopens. */
  app.post<{ Params: { id: string } }>("/api/findings/:id/sync", async (req) => {
    const id = Number(req.params.id);
    return maybeSync(id, currentVote(id), "1");
  });

  app.delete<{ Params: { id: string } }>("/api/reviews/:id", async (req) => {
    deleteMergeRequest(db, Number(req.params.id));
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/scores/:id", async (req) => {
    deleteScore(db, Number(req.params.id));
    return { ok: true };
  });

  app.patch<{ Params: { id: string }; Body: { category: string | null; correctedScore: number; reason: string; correctedNote: string | null } }>(
    "/api/corrections/:id",
    async (req) => {
      updateCorrection(db, Number(req.params.id), req.body);
      return { ok: true };
    },
  );

  app.delete<{ Params: { id: string } }>("/api/corrections/:id", async (req) => {
    deleteCorrection(db, Number(req.params.id));
    return { ok: true };
  });

  /**
   * A reviewer's comment (one the review missed) becomes memory for the MR's author, in their
   * own words or edited. It's an insight like `distill` makes, so memory repos share it.
   */
  app.post<{ Params: { id: string }; Body: { text?: string } }>("/api/comments/:id/insight", async (req, reply) => {
    const text = req.body?.text?.trim() ?? "";
    if (!text) return reply.code(400).send({ error: "text is required" });
    if (text.length > 600) return reply.code(400).send({ error: "Keep it under 600 characters: one lesson, not the whole thread." });
    const c = db
      .prepare(
        `SELECT hrc.id, hrc.merge_request_id, hrc.insight_id, mr.author_username, mr.project_id, p.forge_host FROM human_review_comments hrc
         JOIN merge_requests mr ON mr.id = hrc.merge_request_id JOIN projects p ON p.id = mr.project_id WHERE hrc.id = ?`,
      )
      .get(Number(req.params.id)) as { id: number; merge_request_id: number; insight_id: number | null; author_username: string; project_id: number; forge_host: string | null } | undefined;
    if (!c) return reply.code(404).send({ error: "not found" });
    if (c.insight_id && db.prepare(`SELECT 1 FROM insights WHERE id = ?`).get(c.insight_id)) return reply.code(409).send({ error: "Already in memory." });
    const insightId = insertInsight(db, { authorUsername: c.author_username, host: c.forge_host, projectId: c.project_id, category: null, insightText: text, evidenceMrIds: [c.merge_request_id] });
    db.prepare(`UPDATE human_review_comments SET insight_id = ? WHERE id = ?`).run(insightId, c.id);
    return { ok: true, insightId };
  });

  app.delete<{ Params: { id: string } }>("/api/insights/:id", async (req) => {
    deleteInsight(db, Number(req.params.id));
    return { ok: true };
  });

  registerSettings(app, { db, forgeFor: opts.forgeFor ?? ((host) => { throw new Error(`No git host client for ${host}`); }) });

  await app.register(fastifyStatic, { root: WEB_DIST, wildcard: false });
  app.setNotFoundHandler((req, reply) => {
    if (req.raw.url?.startsWith("/api/")) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    reply.sendFile("index.html");
  });

  return app;
}

export async function startDashboard(opts: DashboardOptions = {}): Promise<void> {
  const port = opts.port ?? 4173;
  const token = randomBytes(24).toString("base64url");
  const app = await buildPanel({ ...opts, db: openDb(), token, port, syncOnStart: true });
  await app.listen({ port, host: "127.0.0.1" });
  console.log(`[panel] open http://127.0.0.1:${port}/?token=${token}`);
  console.log("[panel] the token changes on every start; local access only.");
}
