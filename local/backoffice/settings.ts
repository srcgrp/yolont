import type { FastifyInstance, FastifyReply } from "fastify";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createForge, parseGitAddress, probeForgeType, type ForgeClient, type ForgeType } from "../../src/forge/index.js";
import { createLlmProvider, type LlmEnv } from "../../src/llm/index.js";
import { ZonesError } from "../../src/zones/zones.js";
import { configFilledKeys, forgeUrl, LLM_ENV_KEYS, loadConfig, type LlmProfile } from "../config/config.js";
import { getSecret, maskSecret, secretBackend } from "../config/secrets.js";
import {
  conventionsMaxLines,
  currentConventions,
  denied,
  dirTree,
  generateConventions,
  lookAtProject,
  pickFiles,
  readSections,
  saveConventions,
  scrubPrompt,
  suggestConventions,
} from "../conventions/generate.js";
import { replayScores, upsertProject } from "../db/repo.js";
import { projectSettingsDir } from "../sync/source.js";
import { forgeToken } from "../forge.js";
import { bareHost } from "../paths.js";
import {
  currentWeights,
  missingSteps,
  PROFILE_NAME,
  PROVIDER_PRESETS,
  readSetupState,
  removeForge,
  removeLlmProfile,
  saveForge,
  saveLlmProfile,
  saveWeights,
  setDefaultLlmProfile,
  testLlmProfile,
  tokenHelpUrl,
  WEIGHT_PRESETS,
} from "../setup/state.js";
import { currentZones, draftZones, renderZonesYaml, saveZones, skipZones } from "../zones/generate.js";

/**
 * Panel settings (Phase 5): every wizard step over HTTP, on the same core as the TUI.
 * Secrets are write-only: accepted here, never returned — GETs show masked values only.
 */
export interface SettingsDeps {
  db: DatabaseSync;
  forgeFor: (host: string) => ForgeClient;
}

type Q = { host?: string; path?: string };
const bad = (reply: FastifyReply, error: string, code = 400) => reply.code(code).send({ error });
const msg = (err: unknown) => (err as Error).message;
/** A masked value echoed back by a client is never a secret — treat it as "not given". */
const secretIn = (v?: string) => (v?.trim() && !v.includes("••••") ? v.trim() : undefined);

const gitlabBases = () => loadConfig().forges.filter((f) => f.type === "gitlab" && f.url).map(forgeUrl);

/** host + path from the query/body; paths contain '/', so never route params. */
function project(q: Q): { host: string; path: string } | null {
  return q.host && q.path ? { host: bareHost(q.host), path: q.path } : null;
}

export function registerSettings(app: FastifyInstance, deps: SettingsDeps): void {
  /** A host with no token makes forgeFor throw; that's a 400 with its message, not a 500. */
  const look = async (reply: FastifyReply, p: { host: string; path: string }) => {
    try {
      return await lookAtProject(deps.forgeFor(p.host), p.path);
    } catch (err) {
      bad(reply, msg(err));
      return null;
    }
  };

  // ---- global settings ----

  app.get("/api/settings", async () => {
    const config = loadConfig();
    const shellKey = LLM_ENV_KEYS.find((k) => process.env[k] && !configFilledKeys().includes(k)) ?? null;
    return {
      secretBackend: secretBackend(),
      shellOverride: shellKey,
      defaultForge: config.defaultForge ?? null,
      forges: config.forges.map((f) => {
        const saved = getSecret(`forge:${f.host}`);
        const any = forgeToken(f.host, f.type);
        return { host: f.host, type: f.type, url: f.url ?? null, token: any ? maskSecret(any) : null, tokenSource: saved ? "saved" : any ? "env" : null, tokenHelp: tokenHelpUrl(f.type, f.host, f.url) };
      }),
      defaultLlmProfile: config.defaultLlmProfile ?? null,
      llmProfiles: config.llmProfiles.map((p) => {
        const key = getSecret(`llm:${p.name}`);
        return { ...p, key: key ? maskSecret(key) : null };
      }),
      providerPresets: PROVIDER_PRESETS,
      weightPresets: WEIGHT_PRESETS,
    };
  });

  /** Address → host/path, and the forge type (saved, from the URL shape, or probed). */
  app.get<{ Querystring: { address?: string } }>("/api/settings/detect", async (req, reply) => {
    const raw = req.query.address?.trim() ?? "";
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.includes("@") ? raw : `https://${raw}`;
    const a = parseGitAddress(withScheme, gitlabBases());
    if (!a) return bad(reply, "Not a git address or MR/PR URL");
    const saved = loadConfig().forges.find((f) => f.host === a.host);
    const type: ForgeType | null = saved?.type ?? a.ref?.type ?? (await probeForgeType(a.host));
    return { host: a.host, projectPath: a.projectPath, type, known: !!saved, tokenHelp: type ? tokenHelpUrl(type, a.host, saved?.url) : null };
  });

  /** Token from the body, else the saved/env one for that host — never another host's. */
  app.post<{ Body: { host: string; type: ForgeType; token?: string; projectPath?: string } }>("/api/settings/forges/test", async (req, reply) => {
    const { type, token, projectPath } = req.body;
    if (!req.body.host || (type !== "gitlab" && type !== "github")) return bad(reply, "host and type are required");
    const host = bareHost(req.body.host);
    const t = secretIn(token) ?? forgeToken(host, type);
    if (!t) return bad(reply, `No token for ${host}`);
    const saved = loadConfig().forges.find((f) => f.host === host);
    const forge = createForge({ type, host, url: saved ? forgeUrl(saved) : undefined, token: t });
    try {
      const me = await forge.getCurrentUser();
      const p = projectPath ? await forge.getProject(projectPath) : null;
      return { ok: true, username: me.username, project: p?.pathWithNamespace ?? null };
    } catch (err) {
      return { ok: false, error: msg(err) };
    }
  });

  app.post<{ Body: { host: string; type: ForgeType; token?: string } }>("/api/settings/forges", async (req, reply) => {
    const { type, token } = req.body;
    if (!req.body.host || (type !== "gitlab" && type !== "github")) return bad(reply, "host and type are required");
    saveForge(bareHost(req.body.host), type, secretIn(token));
    return { ok: true };
  });

  app.delete<{ Querystring: { host?: string } }>("/api/settings/forges", async (req, reply) => {
    if (!req.query.host) return bad(reply, "host is required");
    removeForge(bareHost(req.query.host));
    return { ok: true };
  });

  type ProfileBody = { name?: string; provider: LlmProfile["provider"]; model: string; baseUrl?: string; key?: string; makeDefault?: boolean };
  const profileOf = (b: ProfileBody) => ({ provider: b.provider, model: b.model?.trim(), ...(b.baseUrl?.trim() && { baseUrl: b.baseUrl.trim() }) });

  /** Test with the key in the body, or the saved key of `name`. */
  app.post<{ Body: ProfileBody }>("/api/settings/llm/test", async (req, reply) => {
    const b = req.body;
    if (!b.provider || !b.model) return bad(reply, "provider and model are required");
    // A saved key only ever goes to its own profile's endpoint, never one the request names.
    const typed = secretIn(b.key);
    const saved = !typed && b.name ? loadConfig().llmProfiles.find((p) => p.name === b.name) : undefined;
    const key = typed ?? (saved ? getSecret(`llm:${saved.name}`) : undefined);
    const target = saved ? { provider: saved.provider, model: b.model?.trim() || saved.model, ...(saved.baseUrl && { baseUrl: saved.baseUrl }) } : profileOf(b);
    const started = Date.now();
    try {
      await testLlmProfile(target, key);
      return { ok: true, ms: Date.now() - started };
    } catch (err) {
      return { ok: false, ms: Date.now() - started, error: msg(err) };
    }
  });

  app.post<{ Body: ProfileBody }>("/api/settings/llm", async (req, reply) => {
    const b = req.body;
    if (!b.name || !PROFILE_NAME.test(b.name)) return bad(reply, "Profile name: letters, digits, . _ -");
    if (!["anthropic", "openai-compatible", "ollama"].includes(b.provider) || !b.model?.trim()) return bad(reply, "provider and model are required");
    if (b.provider === "openai-compatible" && !b.baseUrl?.trim()) return bad(reply, "An openai-compatible profile needs a base URL");
    const existing = loadConfig().llmProfiles.find((p) => p.name === b.name);
    const next = profileOf(b);
    if (existing && !secretIn(b.key) && existing.provider !== "ollama" && (existing.provider !== next.provider || (existing.baseUrl ?? "") !== (next.baseUrl ?? ""))) {
      return bad(reply, "The endpoint changed — enter the API key again (a saved key never moves to a new endpoint).");
    }
    try {
      saveLlmProfile({ name: b.name, ...next } as LlmProfile, secretIn(b.key), b.makeDefault ?? true);
    } catch (err) {
      return bad(reply, msg(err));
    }
    return { ok: true };
  });

  app.post<{ Body: { name: string } }>("/api/settings/llm/default", async (req, reply) => {
    try {
      setDefaultLlmProfile(req.body.name);
    } catch (err) {
      return bad(reply, msg(err));
    }
    return { ok: true };
  });

  app.delete<{ Querystring: { name?: string } }>("/api/settings/llm", async (req, reply) => {
    if (!req.query.name) return bad(reply, "name is required");
    removeLlmProfile(req.query.name);
    return { ok: true };
  });

  // ---- per project ----

  app.get("/api/setup/projects", async () => deps.db.prepare("SELECT id, forge_host AS host, path_with_namespace AS path FROM projects WHERE forge_host IS NOT NULL ORDER BY path_with_namespace").all());

  /**
   * Adds a project by address, checked against its git host with your saved token for that host:
   * it must exist and you must be able to see it. Stored under the host's own id and path.
   */
  app.post<{ Body: { address?: string } }>("/api/setup/projects", async (req, reply) => {
    const raw = req.body?.address?.trim() ?? "";
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.includes("@") ? raw : `https://${raw}`;
    const a = parseGitAddress(withScheme, gitlabBases());
    if (!a) return bad(reply, "Not a git address or MR/PR URL");
    const host = bareHost(a.host);
    try {
      const fp = await deps.forgeFor(host).getProject(a.projectPath);
      const id = upsertProject(deps.db, { host, id: fp.id, pathWithNamespace: fp.pathWithNamespace, name: fp.name });
      return { id, host, path: fp.pathWithNamespace };
    } catch (err) {
      return bad(reply, `${host} couldn't confirm ${a.projectPath}: ${msg(err)}`);
    }
  });

  /** Writes only for a project the git host confirmed (added above) or that you reviewed. */
  const known = (p: { host: string; path: string }) =>
    !!deps.db.prepare("SELECT 1 FROM projects WHERE forge_host = ? AND lower(path_with_namespace) = lower(?)").get(p.host, p.path);
  const unknown = (reply: FastifyReply) => bad(reply, "Add this project first (Projects → Open checks it with its git host).");

  /** Removes our conventions/zones file (yours, or the memory repo's: the next sync removes it for the team). */
  const remove = (reply: FastifyReply, p: { host: string; path: string } | null, files: string[], fromRepo: (p: { host: string; path: string }) => boolean) => {
    if (!p) return bad(reply, "host and path are required");
    if (!known(p)) return unknown(reply);
    if (fromRepo(p)) return bad(reply, "This comes from the repo's .yolont/ — delete it there.");
    const dir = projectSettingsDir(p.host, p.path);
    const gone = files.map((f) => join(dir, f)).filter((f) => existsSync(f));
    for (const f of gone) rmSync(f);
    return { ok: true, removed: gone };
  };

  app.delete<{ Querystring: Q }>("/api/setup/conventions", async (req, reply) => remove(reply, project(req.query), ["conventions.md"], (p) => currentConventions(p.host, p.path).fromRepo));
  app.delete<{ Querystring: Q }>("/api/setup/zones", async (req, reply) => remove(reply, project(req.query), ["zones.yaml", "zones.graph.json"], (p) => currentZones(p.host, p.path).fromRepo));

  app.get<{ Querystring: Q }>("/api/setup/project", async (req, reply) => {
    const p = project(req.query);
    if (!p) return bad(reply, "host and path are required");
    const conv = currentConventions(p.host, p.path);
    const zones = currentZones(p.host, p.path);
    const read = (f: string | null) => (f && existsSync(f) ? readFileSync(f, "utf8") : null);
    const row = deps.db.prepare("SELECT id FROM projects WHERE forge_host = ? AND lower(path_with_namespace) = lower(?)").get(p.host, p.path) as { id: number } | undefined;
    return {
      ...p,
      projectId: row?.id ?? null,
      missing: missingSteps({ host: p.host, projectPath: p.path }),
      conventions: { ...conv, text: read(conv.path), maxLines: conventionsMaxLines() },
      zones: { path: zones.path, fromRepo: zones.fromRepo, graph: zones.graph, text: read(zones.path), skipped: readSetupState(p.host, p.path).zones === "skip" },
      weights: currentWeights(p.host, p.path),
      llmReady: !!llmOrNull(),
    };
  });

  app.put<{ Body: Q & { text: string } }>("/api/setup/conventions", async (req, reply) => {
    const p = project(req.body);
    if (!p || typeof req.body.text !== "string") return bad(reply, "host, path and text are required");
    if (!known(p)) return unknown(reply);
    if (currentConventions(p.host, p.path).fromRepo) return bad(reply, "This project's conventions come from the repo's .yolont/ — edit them there.");
    try {
      return { ok: true, path: saveConventions(p.host, p.path, req.body.text) };
    } catch (err) {
      return bad(reply, msg(err));
    }
  });

  app.post<{ Body: Q }>("/api/setup/conventions/suggest", async (req, reply) => {
    const p = project(req.body);
    if (!p) return bad(reply, "host and path are required");
    const found = await look(reply, p);
    if (!found) return reply;
    const file = suggestConventions(found.stack, currentConventions(p.host, p.path).path ?? undefined);
    return { stack: found.stack, file, text: readFileSync(file, "utf8") };
  });

  /** Step 1 of generation: what would be sent. Nothing leaves the machine here. */
  app.post<{ Body: Q }>("/api/setup/conventions/plan", async (req, reply) => {
    const p = project(req.body);
    if (!p) return bad(reply, "host and path are required");
    const found = await look(reply, p);
    if (!found) return reply;
    if (!found.source) return bad(reply, `Couldn't list the project's files: ${found.error}`);
    return { source: found.source.label, local: !!found.local, stack: found.stack, files: pickFiles(found.files) };
  });

  /**
   * Step 2: send the approved files. Trust boundary: the list is re-derived server-side — only
   * paths the fresh crawl would pick (so never `.env`, keys, or anything unlisted) survive, and
   * the exact prompt is gitleaks-scanned. A scanner failure needs an explicit allowUnscanned.
   */
  app.post<{ Body: Q & { files?: string[]; allowUnscanned?: boolean } }>("/api/setup/conventions/generate", async (req, reply) => {
    const p = project(req.body);
    if (!p) return bad(reply, "host and path are required");
    const llm = llmOrNull();
    if (!llm) return bad(reply, "No LLM configured — add a profile in Settings first.");
    const found = await look(reply, p);
    if (!found) return reply;
    if (!found.source) return bad(reply, `Couldn't list the project's files: ${found.error}`);
    const { files: all, source, stack } = found;
    if (req.body.files !== undefined && (!Array.isArray(req.body.files) || !req.body.files.every((f) => typeof f === "string"))) return bad(reply, "files must be a list of paths");
    const allowed = new Set(pickFiles(all));
    const asked = req.body.files ?? [...allowed];
    const rejected = asked.filter((f) => !allowed.has(f) || denied(f));
    if (rejected.length) return bad(reply, `Not allowed to send: ${rejected.join(", ")}`);

    let scrub;
    try {
      scrub = await scrubPrompt(`${p.host}/${p.path}`, stack, dirTree(all), await readSections(source!, asked));
    } catch (err) {
      return bad(reply, `Nothing sent: ${msg(err)}`);
    }
    if (scrub.scannerFailed && !req.body.allowUnscanned) return reply.code(409).send({ scannerFailed: true, error: `gitleaks couldn't run (${scrub.scannerError}). Nothing sent.` });
    try {
      const out = await generateConventions(llm, scrub.prompt);
      return { ...out, dropped: scrub.dropped, sent: scrub.sent.map((s) => s.path), scannerFailed: scrub.scannerFailed };
    } catch (err) {
      return bad(reply, `Generation failed: ${msg(err)}`, 502);
    }
  });

  app.put<{ Body: Q & { text: string } }>("/api/setup/zones", async (req, reply) => {
    const p = project(req.body);
    if (!p || typeof req.body.text !== "string") return bad(reply, "host, path and text are required");
    if (!known(p)) return unknown(reply);
    if (currentZones(p.host, p.path).fromRepo) return bad(reply, "This project's zones come from the repo's .yolont/ — edit them there.");
    try {
      const out = saveZones(p.host, p.path, req.body.text);
      return { ok: true, path: out, skipped: out === null };
    } catch (err) {
      if (err instanceof ZonesError) return bad(reply, err.message);
      throw err;
    }
  });

  app.post<{ Body: Q }>("/api/setup/zones/draft", async (req, reply) => {
    const p = project(req.body);
    if (!p) return bad(reply, "host and path are required");
    const found = await look(reply, p);
    if (!found) return reply;
    if (!found.source) return bad(reply, `Couldn't list the project's files: ${found.error}`);
    const d = draftZones(found.files, found.stack);
    return { yaml: renderZonesYaml(d.zones, d.templates), matched: d.matched, templates: d.templates, stack: found.stack };
  });

  app.post<{ Body: Q }>("/api/setup/zones/skip", async (req, reply) => {
    const p = project(req.body);
    if (!p) return bad(reply, "host and path are required");
    skipZones(p.host, p.path);
    return { ok: true };
  });

  /** weights null = keep the built-in rubric (remembered). */
  app.put<{ Body: Q & { weights: Record<string, number> | null; threshold?: number; maxRounds?: number } }>("/api/setup/weights", async (req, reply) => {
    const p = project(req.body);
    if (!p) return bad(reply, "host and path are required");
    if (currentWeights(p.host, p.path).fromRepo) return bad(reply, "This project's weights come from the repo's .yolont/rubric.yml — change them there.");
    try {
      return { ok: true, path: saveWeights(p.host, p.path, req.body.weights, req.body.threshold, req.body.maxRounds) };
    } catch (err) {
      return bad(reply, msg(err));
    }
  });

  app.post<{ Body: Q & { weights: Record<string, number>; threshold?: number } }>("/api/setup/weights/replay", async (req, reply) => {
    const p = project(req.body);
    if (!p || !req.body.weights) return bad(reply, "host, path and weights are required");
    const row = deps.db.prepare("SELECT id FROM projects WHERE forge_host = ? AND lower(path_with_namespace) = lower(?)").get(p.host, p.path) as { id: number } | undefined;
    if (!row) return { rows: [], skipped: 0 };
    const saved = currentWeights(p.host, p.path).threshold;
    return replayScores(deps.db, row.id, req.body.weights, req.body.threshold ?? saved, 20, saved);
  });
}

function llmOrNull() {
  try {
    return createLlmProvider(process.env as LlmEnv);
  } catch {
    return null;
  }
}
