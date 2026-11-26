import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GitlabClient } from "../../src/gitlab/client.js";
import { openDb } from "../db/client.js";
import {
  addFindingTag,
  commentVolumeByAuthor,
  deleteCorrection,
  deleteFindingVote,
  deleteInsight,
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

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIST = join(__dirname, "web", "dist");

export interface DashboardOptions {
  port?: number;
  /** Enables posting vote/tag decisions back to GitLab finding threads. */
  gitlab?: { host: string; token: string };
}

export async function startDashboard(opts: DashboardOptions = {}): Promise<void> {
  const db = openDb();
  const app = Fastify({ logger: false });
  const gitlab = opts.gitlab ? new GitlabClient(opts.gitlab) : null;

  const currentVote = (findingId: number): Vote =>
    (db.prepare(`SELECT vote FROM finding_votes WHERE finding_id = ?`).get(findingId) as { vote: Vote } | undefined)?.vote ?? null;

  /** DB change is already committed; `?sync=1` mirrors it to the finding's GitLab thread. */
  async function maybeSync(findingId: number, prevVote: Vote, sync: string | undefined) {
    if (sync !== "1") return { ok: true, synced: false };
    if (!gitlab) return { ok: true, synced: false, error: "GitLab not configured — set CI_SERVER_URL and GITLAB_API_TOKEN" };
    const result = await syncFindingDecision(db, gitlab, findingId, prevVote);
    if (result.error) console.error(`[dashboard] GitLab sync failed for finding ${findingId}: ${result.error}`);
    return { ok: true, ...result };
  }

  app.get("/api/authors", async () => {
    return listAuthors(db).map((author) => {
      const trend = computeAuthorTrend(db, author.username);
      return { username: author.username, name: author.name, trend };
    });
  });

  app.get<{ Params: { username: string }; Querystring: { project?: string } }>(
    "/api/authors/:username",
    async (req) => {
      const { username } = req.params;
      const projectId = req.query.project ? Number(req.query.project) : undefined;
      const scores = listAuthorScores(db, username).map((s) => ({
        ...s,
        category_scores: JSON.parse(s.category_scores_json),
        findings: JSON.parse(s.findings_json),
      }));
      return {
        username,
        scores,
        corrections: listAuthorCorrections(db, username, 100, projectId),
        comments: listAuthorComments(db, username),
        insights: listInsights(db, username, projectId),
        trend: computeAuthorTrend(db, username),
      };
    },
  );

  app.get<{ Querystring: { author?: string; project?: string } }>("/api/insights", async (req) => {
    const { author, project } = req.query;
    return listInsights(db, author, project ? Number(project) : undefined);
  });

  app.get("/api/projects", async () => db.prepare("SELECT id, path_with_namespace, name, forge_host FROM projects ORDER BY path_with_namespace, forge_host").all());

  app.get("/api/comment-volume", async () => commentVolumeByAuthor(db));

  app.get("/api/reviews", async () => listReviews(db));

  app.get<{ Params: { id: string } }>("/api/reviews/:id", async (req, reply) => {
    const mergeRequestId = Number(req.params.id);
    const mr = getMergeRequestById(db, mergeRequestId);
    if (!mr) return reply.code(404).send({ error: "not found" });
    return {
      mr,
      scores: listScoresForMr(db, mergeRequestId).map((s) => ({
        ...s,
        category_scores: JSON.parse(s.category_scores_json),
        findings: JSON.parse(s.findings_json),
      })),
      corrections: listCorrectionsForMr(db, mergeRequestId),
      comments: listCommentsForMr(db, mergeRequestId),
      findings: listFindingsForMr(db, mergeRequestId),
      zoneHits: listZoneHitsForMr(db, mergeRequestId),
    };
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

  app.get<{ Querystring: { project?: string; author?: string; tag?: string } }>("/api/findings", async (req) => {
    const { project, author, tag } = req.query;
    return queryFindings(db, { projectId: project ? Number(project) : undefined, authorUsername: author, tag });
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

  app.delete<{ Params: { id: string } }>("/api/insights/:id", async (req) => {
    deleteInsight(db, Number(req.params.id));
    return { ok: true };
  });

  await app.register(fastifyStatic, { root: WEB_DIST, wildcard: false });
  app.setNotFoundHandler((req, reply) => {
    if (req.raw.url?.startsWith("/api/")) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    reply.sendFile("index.html");
  });

  const port = opts.port ?? 4173;
  await app.listen({ port, host: "127.0.0.1" });
  console.log(`[dashboard] listening on http://127.0.0.1:${port}`);
}
