import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../db/client.js";
import {
  commentVolumeByAuthor,
  deleteCorrection,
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
  listInsights,
  listReviews,
  listScoresForMr,
  updateCorrection,
} from "../db/repo.js";
import { computeAuthorTrend } from "../memory/trend.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIST = join(__dirname, "web", "dist");

export interface DashboardOptions {
  port?: number;
}

export async function startDashboard(opts: DashboardOptions = {}): Promise<void> {
  const db = openDb();
  const app = Fastify({ logger: false });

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

  app.get("/api/projects", async () => db.prepare("SELECT id, path_with_namespace, name FROM projects ORDER BY path_with_namespace").all());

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
    };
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
