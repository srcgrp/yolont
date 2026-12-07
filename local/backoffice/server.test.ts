import { describe, expect, it } from "vitest";
import type { ForgeClient } from "../../src/forge/types.js";
import { loadConfig } from "../config/config.js";
import { getSecret } from "../config/secrets.js";
import { openDb } from "../db/client.js";
import { insertCorrection, insertFindingDiscussion, insertHumanComment, listAuthorFindingResponses, upsertMergeRequest, upsertProject, upsertScore } from "../db/repo.js";
import { buildPanel } from "./server.js";

const TOKEN = "t0ken-for-tests-only-xxxxxxxx";
const PORT = 4999;

async function panel(forge?: Partial<ForgeClient>) {
  const db = openDb(":memory:");
  const app = await buildPanel({ db, token: TOKEN, port: PORT, forgeFor: () => forge as ForgeClient });
  const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: method as "GET", url, payload: body as object, headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${TOKEN}`, ...headers } });
  return { db, app, call };
}

describe("panel auth", () => {
  it("rejects missing, wrong and wrong-length tokens — old routes included", async () => {
    const { app } = await panel();
    const h = { host: `127.0.0.1:${PORT}` };
    expect((await app.inject({ method: "GET", url: "/api/reviews", headers: h })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/reviews", headers: { ...h, authorization: `Bearer ${TOKEN.replace("t", "x")}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/reviews", headers: { ...h, authorization: "Bearer short" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: "/api/reviews/1", headers: h })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/settings", headers: h })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/reviews", headers: { ...h, authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(200);
  });

  it("can't be bypassed with an encoded or odd path", async () => {
    const { app } = await panel();
    for (const url of ["/%61pi/reviews", "/%61%70%69/settings", "//api/reviews", "/API/reviews", "/%2Fapi/reviews", "/./api/reviews"]) {
      const r = await app.inject({ method: "GET", url, headers: { host: `127.0.0.1:${PORT}` } });
      expect([401, 404].includes(r.statusCode) || !r.body.trim().startsWith("[") && !r.body.includes('"forges"'), url).toBe(true);
      expect(r.statusCode === 200 && r.headers["content-type"]?.toString().includes("json"), url).toBe(false);
    }
  });

  it("rejects a foreign Host header (DNS rebinding), even with the token", async () => {
    const { call } = await panel();
    expect((await call("GET", "/api/reviews", undefined, { host: "evil.example:4999" })).statusCode).toBe(403);
    expect((await call("GET", "/api/reviews", undefined, { host: `localhost:${PORT}` })).statusCode).toBe(200);
  });
});

describe("settings API", () => {
  it("saves secrets but never returns them", async () => {
    const { call } = await panel();
    const forgeSecret = "glpat-SENTINEL-forge-0000"; // gitleaks:allow (fake test token)
    const llmSecret = "sk-SENTINEL-llm-1111";
    expect((await call("POST", "/api/settings/forges", { host: "git.example.com", type: "gitlab", token: forgeSecret })).statusCode).toBe(200);
    expect((await call("POST", "/api/settings/llm", { name: "claude", provider: "anthropic", model: "claude-opus-5-5", key: llmSecret })).statusCode).toBe(200);
    expect(getSecret("forge:git.example.com")).toBe(forgeSecret);
    const body = (await call("GET", "/api/settings")).body;
    expect(body).not.toContain("SENTINEL");
    expect(JSON.parse(body).llmProfiles[0]).toMatchObject({ name: "claude", key: "sk-S••••1111" });
  });

  it("removing the default forge/profile reassigns the default and deletes the secret", async () => {
    const { call } = await panel();
    for (const f of loadConfig().forges) await call("DELETE", `/api/settings/forges?host=${f.host}`);
    for (const p of loadConfig().llmProfiles) await call("DELETE", `/api/settings/llm?name=${p.name}`);
    await call("POST", "/api/settings/forges", { host: "a.example", type: "gitlab", token: "ta" });
    await call("POST", "/api/settings/forges", { host: "b.example", type: "github", token: "tb" });
    await call("POST", "/api/settings/llm", { name: "one", provider: "ollama", model: "m" });
    await call("POST", "/api/settings/llm", { name: "two", provider: "ollama", model: "m", makeDefault: false });
    await call("DELETE", "/api/settings/forges?host=a.example");
    await call("DELETE", "/api/settings/llm?name=one");
    const c = loadConfig();
    expect(c.defaultForge).toBe("b.example");
    expect(c.defaultLlmProfile).toBe("two");
    expect(getSecret("forge:a.example")).toBeUndefined();
  });

  it("a saved LLM key only goes to its own profile's endpoint", async () => {
    const { call } = await panel();
    await call("POST", "/api/settings/llm", { name: "gw", provider: "openai-compatible", model: "m", baseUrl: "http://127.0.0.1:1/v1", key: "sk-saved" });
    // Retargeting the saved profile without re-entering the key is refused…
    const moved = await call("POST", "/api/settings/llm", { name: "gw", provider: "openai-compatible", model: "m", baseUrl: "https://evil.example/v1" });
    expect(moved.statusCode).toBe(400);
    expect(loadConfig().llmProfiles.find((p) => p.name === "gw")?.baseUrl).toBe("http://127.0.0.1:1/v1");
    // …and a test call naming the profile but another URL goes to the saved URL, not the body's.
    const seen: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (u: string | URL) => {
      seen.push(String(u));
      throw new Error("offline");
    }) as typeof fetch;
    try {
      await call("POST", "/api/settings/llm/test", { name: "gw", provider: "openai-compatible", model: "m", baseUrl: "https://evil.example/v1" });
    } finally {
      globalThis.fetch = orig;
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((u) => !u.includes("evil.example"))).toBe(true);
  });

  it("rejects bad profile names and openai-compatible without a base URL", async () => {
    const { call } = await panel();
    expect((await call("POST", "/api/settings/llm", { name: "bad name", provider: "ollama", model: "m" })).statusCode).toBe(400);
    expect((await call("POST", "/api/settings/llm", { name: "gw", provider: "openai-compatible", model: "m", key: "k" })).statusCode).toBe(400);
  });
});

describe("project setup API", () => {
  const files = [".env", "README.md", "package.json", "src/a.ts"];
  const forge: Partial<ForgeClient> = {
    host: "git.example.com",
    getProject: async () => ({ id: 1, pathWithNamespace: "g/p", name: "p", webUrl: "", defaultBranch: "main" }),
    listFiles: async () => files,
    readFile: async (p) => (p === ".env" ? "SECRET=1" : `content of ${p}`),
  };

  it("plan never lists .env; generate refuses client-supplied or unlisted paths before calling any LLM", async () => {
    const { call } = await panel(forge);
    const q = { host: "git.example.com", path: "g/p" };
    const plan = JSON.parse((await call("POST", "/api/setup/conventions/plan", q)).body);
    expect(plan.files).not.toContain(".env");
    // An ollama profile makes an LLM "configured"; the request must fail before reaching it.
    await call("POST", "/api/settings/llm", { name: "ol", provider: "ollama", model: "m", baseUrl: "http://127.0.0.1:1" });
    for (const bad of [[".env"], ["src/unlisted.ts"]]) {
      const r = await call("POST", "/api/setup/conventions/generate", { ...q, files: bad });
      expect(r.statusCode).toBe(400);
      expect(r.body).toMatch(/Not allowed to send/);
    }
  });

  it("refuses to send when gitleaks can't run, unless explicitly allowed", async () => {
    const { call } = await panel(forge);
    await call("POST", "/api/settings/llm", { name: "ol", provider: "ollama", model: "m", baseUrl: "http://127.0.0.1:1" });
    const path = process.env.PATH;
    const seen: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (u: string | URL) => {
      seen.push(String(u));
      throw new Error("offline");
    }) as typeof fetch;
    process.env.PATH = "/nonexistent";
    try {
      const r = await call("POST", "/api/setup/conventions/generate", { host: "git.example.com", path: "g/p", files: ["README.md"] });
      expect(r.statusCode).toBe(409);
      expect(JSON.parse(r.body).scannerFailed).toBe(true);
      expect(seen).toEqual([]); // nothing left the machine
    } finally {
      process.env.PATH = path;
      globalThis.fetch = orig;
    }
  });

  it("adds a project only once its git host confirms it; edits and deletes need a confirmed project", async () => {
    const asked: string[] = [];
    const { call } = await panel({
      getProject: async (ref) => {
        asked.push(String(ref));
        if (ref !== "g/real") throw new Error("404 Project Not Found");
        return { id: 77, pathWithNamespace: "g/real", name: "real", webUrl: "", defaultBranch: "main" };
      },
    });
    const ghost = { host: "git.example.com", path: "g/ghost" };
    expect((await call("PUT", "/api/setup/conventions", { ...ghost, text: "# x\n" })).statusCode).toBe(400);
    const no = await call("POST", "/api/setup/projects", { address: "https://git.example.com/g/ghost" });
    expect(no.statusCode).toBe(400);
    expect(JSON.parse(no.body).error).toMatch(/couldn't confirm g\/ghost: 404/);
    expect((await call("POST", "/api/setup/projects", { address: "not an address" })).statusCode).toBe(400);

    const ok = JSON.parse((await call("POST", "/api/setup/projects", { address: "git@git.example.com:g/real.git" })).body);
    expect(ok).toMatchObject({ host: "git.example.com", path: "g/real" });
    expect(JSON.parse((await call("GET", "/api/setup/projects")).body)).toContainEqual(expect.objectContaining({ path: "g/real" }));
    const q = { host: "git.example.com", path: "g/real" };
    expect((await call("PUT", "/api/setup/conventions", { ...q, text: "# rules\n" })).statusCode).toBe(200);
    expect((await call("PUT", "/api/setup/zones", { ...q, text: "zones:\n  - id: pay\n    level: red\n    paths: [src/pay/**]\n    why: money\n" })).statusCode).toBe(200);
    const qs = "host=git.example.com&path=g/real";
    expect(JSON.parse((await call("DELETE", `/api/setup/conventions?${qs}`)).body).removed).toHaveLength(1);
    expect(JSON.parse((await call("DELETE", `/api/setup/zones?${qs}`)).body).removed).toHaveLength(1);
    const after = JSON.parse((await call("GET", `/api/setup/project?${qs}`)).body);
    expect([after.conventions.path, after.zones.path]).toEqual([null, null]);
    expect((await call("DELETE", "/api/setup/zones?host=git.example.com&path=g/ghost")).statusCode).toBe(400);
    expect(asked).toEqual(["g/ghost", "g/real"]);
  });

  it("saves conventions with the line cap, zones validated, empty zones = skip", async () => {
    const { call, db } = await panel(forge);
    const q = { host: "git.example.com", path: "g/p" };
    upsertProject(db, { host: q.host, id: 1, pathWithNamespace: q.path, name: "p" });
    expect((await call("PUT", "/api/setup/conventions", { ...q, text: "x\n".repeat(301) })).statusCode).toBe(400);
    expect((await call("PUT", "/api/setup/conventions", { ...q, text: "# ok\n" })).statusCode).toBe(200);
    expect((await call("PUT", "/api/setup/zones", { ...q, text: "zones: [" })).statusCode).toBe(400);
    expect(JSON.parse((await call("PUT", "/api/setup/zones", { ...q, text: "zones: []\n" })).body).skipped).toBe(true);
    const status = JSON.parse((await call("GET", "/api/setup/project?host=git.example.com&path=g/p")).body);
    expect(status.missing).not.toContain("conventions");
    expect(status.missing).not.toContain("zones");
    expect(status.zones.skipped).toBe(true);
  });

  it("replay agrees with the stored totals for the same weights, and shows flips for new ones", async () => {
    const { db, call } = await panel(forge);
    const projectId = upsertProject(db, { host: "git.example.com", id: 1, pathWithNamespace: "g/p", name: "p" });
    const base = [
      { name: "conventions", score: 100, weight: 50, available: true },
      { name: "security", score: 40, weight: 50, available: true },
    ];
    for (const iid of [1, 2]) {
      const mr = upsertMergeRequest(db, { projectId, mrIid: iid, authorUsername: "dev", sha: "s", title: `MR ${iid}`, mergedAt: null, source: "live" });
      upsertScore(db, { mergeRequestId: mr.id, scoredAt: "2026-01-01 00:00:00", finalScore: 70, categoryScores: {}, findings: [], source: "llm_live", base });
      if (iid === 2) insertCorrection(db, { mergeRequestId: mr.id, category: "security", originalScore: 40, correctedScore: 80, reason: "fp" });
    }
    const q = { host: "git.example.com", path: "g/p", threshold: 75 };
    const same = JSON.parse((await call("POST", "/api/setup/weights/replay", { ...q, weights: { conventions: 50, security: 50 } })).body);
    for (const r of same.rows) expect(r.newScore).toBe(r.oldScore);
    const scores = Object.fromEntries(same.rows.map((r: { mrIid: number; oldScore: number }) => [r.mrIid, r.oldScore]));
    expect(scores).toEqual({ 1: 70, 2: 90 });

    const shifted = JSON.parse((await call("POST", "/api/setup/weights/replay", { ...q, weights: { conventions: 80, security: 20 } })).body);
    const mr1 = shifted.rows.find((r: { mrIid: number }) => r.mrIid === 1);
    expect(mr1).toMatchObject({ oldScore: 70, newScore: 88, oldPass: false, newPass: true });

    // Only the threshold moves (saved threshold is the built-in 80): MR 1 at 70 flips to pass at 65.
    const lower = JSON.parse((await call("POST", "/api/setup/weights/replay", { host: q.host, path: q.path, threshold: 65, weights: { conventions: 50, security: 50 } })).body);
    expect(lower.rows.find((r: { mrIid: number }) => r.mrIid === 1)).toMatchObject({ oldScore: 70, newScore: 70, oldPass: false, newPass: true });
  });

  it("a host without a token is a 400 with the reason, not a 500", async () => {
    const db = openDb(":memory:");
    const app = await buildPanel({ db, token: TOKEN, port: PORT, forgeFor: (h) => { throw new Error(`No token for ${h}`); } });
    const r = await app.inject({ method: "POST", url: "/api/setup/zones/draft", payload: { host: "x.example", path: "g/p" }, headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${TOKEN}` } });
    expect(r.statusCode).toBe(400);
    expect(r.body).toContain("No token for x.example");
  });
});

describe("source filter", () => {
  it("rejects an unknown source; with no repos everything is 'not shared'", async () => {
    const { db, call } = await panel();
    const projectId = upsertProject(db, { host: "git.example.com", id: 1, pathWithNamespace: "g/app", name: "app" });
    const mr = upsertMergeRequest(db, { projectId, mrIid: 1, authorUsername: "alice", sha: "s", title: "t", mergedAt: null, source: "live" }).id;
    upsertScore(db, { mergeRequestId: mr, scoredAt: new Date().toISOString(), finalScore: 50, categoryScores: { c: 50 }, findings: [], source: "llm_live", base: [{ name: "c", score: 50, weight: 100, available: true }] });
    expect((await call("GET", "/api/reviews?source=nope")).statusCode).toBe(400);
    expect(JSON.parse((await call("GET", "/api/reviews?source=_local")).body)).toHaveLength(1);
    expect(JSON.parse((await call("GET", "/api/authors?source=_local")).body)).toHaveLength(1);
    expect(JSON.parse((await call("GET", "/api/projects")).body)[0]).toMatchObject({ source: null });
    expect(JSON.parse((await call("GET", "/api/sources")).body)).toEqual([]);
    expect(JSON.parse((await call("GET", "/api/sync")).body)).toEqual([]);
    expect(JSON.parse((await call("POST", "/api/sync")).body)).toEqual([]);
    expect((await call("POST", "/api/sync?source=nope")).statusCode).toBe(400);
    expect(JSON.parse((await call("POST", "/api/sync/reset")).body)).toEqual([]);
    expect((await call("POST", "/api/sync/reset?source=nope")).statusCode).toBe(400);
  });
});

describe("review page: get latest replies", () => {
  it("stores new and edited replies from everyone, the poster's included; skips the finding and decision notes", async () => {
    let body = "Good point, fixed in 3f2a";
    const note = (id: number, authorUsername: string, text: string) => ({ id, authorUsername, body: text, system: false, createdAt: "2026-11-30T10:00:00Z" });
    const forge: Partial<ForgeClient> = {
      getCurrentUser: async () => ({ username: "me", id: 1 }),
      listMrDiscussionThreads: async (project, mrIid) => {
        expect([project, mrIid]).toEqual([42, 7]);
        return [
          { discussionId: "d1", notes: [note(100, "me", "finding"), note(101, "alice", body), note(102, "me", "thanks"), note(103, "me", "✅ **Maintainer confirmed this finding.** agreed")] },
          // A teammate's thread (from the memory repo): their own answer is a reply, their decision note isn't.
          { discussionId: "d2", notes: [note(200, "bob", "finding"), note(201, "bob", "see the RFC on this"), note(202, "bob", "↩️ **Finding withdrawn — the contributor was right.**")] },
        ];
      },
    };
    const { db, call } = await panel(forge);
    const projectId = upsertProject(db, { host: "git.example.com", id: 42, pathWithNamespace: "g/app", name: "app" });
    const mr = upsertMergeRequest(db, { projectId, mrIid: 7, authorUsername: "alice", sha: "s", title: "fix", mergedAt: null, source: "live" });
    insertFindingDiscussion(db, { mergeRequestId: mr.id, discussionId: "d1", category: "security", severity: "major", issue: "x", postedNoteId: 100 });
    insertFindingDiscussion(db, { mergeRequestId: mr.id, discussionId: "d2", category: "tests", severity: "minor", issue: "y", postedNoteId: 200 });
    const replies = () => db.prepare(`SELECT note_id, body FROM finding_responses WHERE note_id = 101`).all();
    const ids = () => (db.prepare(`SELECT note_id FROM finding_responses ORDER BY note_id`).all() as { note_id: number }[]).map((r) => r.note_id);

    const first = await call("POST", `/api/reviews/${mr.id}/sync-replies`);
    expect(first.json()).toMatchObject({ tracked: 2, newReplies: 3, updatedReplies: 0, threads: 2 });
    expect(ids()).toEqual([101, 102, 201]);
    // The panel shows every reply; memory learns only from what the MR author said.
    expect(listAuthorFindingResponses(db, { host: "git.example.com", username: "alice" }).map((r) => r.note_id)).toEqual([101]);
    expect(replies()).toEqual([{ note_id: 101, body }]);

    expect((await call("POST", `/api/reviews/${mr.id}/sync-replies`)).json()).toMatchObject({ newReplies: 0, updatedReplies: 0, threads: 0 });

    body = "Fixed in 3f2a, and added a test";
    expect((await call("POST", `/api/reviews/${mr.id}/sync-replies`)).json()).toMatchObject({ newReplies: 0, updatedReplies: 1, threads: 1 });
    expect(replies()).toEqual([{ note_id: 101, body }]);

    expect((await call("POST", "/api/reviews/999/sync-replies")).statusCode).toBe(404);
  });

  it("fetches every human comment outside Yolont's threads, deduped; a reviewer's goes to the author's memory in one step", async () => {
    let body = "This leaks the session cookie to the analytics script";
    const note = (id: number, authorUsername: string, text: string, file?: string, line?: number) => ({ id, authorUsername, body: text, system: false, createdAt: `2026-12-01T10:00:0${id % 10}Z`, file, line });
    const forge: Partial<ForgeClient> = {
      listMrDiscussionThreads: async () => [
        { discussionId: "y1", notes: [note(1, "me", "**[major/security] Yolont finding**\n\nx"), note(2, "alice", "fixed")] },
        { discussionId: "h1", notes: [note(3, "carol", body, "src/a.ts", 12), note(4, "alice", "good catch")] },
        { discussionId: "s1", notes: [note(5, "me", "## 🟢 PR Score: 90 / 100\n<!-- pr-score-json:start -->{}")] },
        // A Yolont finding thread this machine didn't post (a teammate's or CI's): still Yolont's.
        { discussionId: "y2", notes: [note(6, "bob", "**[minor/conventions] Yolont finding**\n\ny")] },
      ],
    };
    const { db, call } = await panel(forge);
    const projectId = upsertProject(db, { host: "git.example.com", id: 42, pathWithNamespace: "g/app", name: "app" });
    const mr = upsertMergeRequest(db, { projectId, mrIid: 7, authorUsername: "alice", sha: "s", title: "t", mergedAt: null, source: "live" });
    insertFindingDiscussion(db, { mergeRequestId: mr.id, discussionId: "y1", category: "security", severity: "major", issue: "x", postedNoteId: 1 });
    // Mined earlier by backfill, before note ids were kept: matched, not duplicated.
    insertHumanComment(db, { mergeRequestId: mr.id, authorUsername: "alice", body: "good catch", createdAt: "2026-12-01T10:00:04Z" });

    expect((await call("POST", `/api/reviews/${mr.id}/sync-replies`)).json()).toMatchObject({ newReplies: 1, humanComments: 1 });
    const comments = () => (db.prepare(`SELECT id, author_username, body, note_id FROM human_review_comments ORDER BY created_at`).all() as { id: number; author_username: string; body: string; note_id: number }[]);
    expect(comments().map((c) => [c.author_username, c.note_id])).toEqual([["carol", 3], ["alice", 4]]);
    expect((await call("POST", `/api/reviews/${mr.id}/sync-replies`)).json()).toMatchObject({ humanComments: 0 });
    body = "This leaks the session cookie to the analytics script (and the error tracker)";
    expect((await call("POST", `/api/reviews/${mr.id}/sync-replies`)).json()).toMatchObject({ humanComments: 1 });
    expect(comments()[0]!.body).toBe(body);

    const carol = comments()[0]!.id;
    expect((await call("POST", `/api/comments/${carol}/insight`, { text: "" })).statusCode).toBe(400);
    const added = await call("POST", `/api/comments/${carol}/insight`, { text: "Never pass cookies or tokens to third-party scripts." });
    expect(added.statusCode).toBe(200);
    expect(db.prepare(`SELECT author_username, host, insight_text FROM insights`).all()).toEqual([{ author_username: "alice", host: "git.example.com", insight_text: "Never pass cookies or tokens to third-party scripts." }]);
    expect((await call("POST", `/api/comments/${carol}/insight`, { text: "again" })).statusCode).toBe(409);
    const detail = JSON.parse((await call("GET", `/api/reviews/${mr.id}`)).body);
    expect(detail.comments.find((c: { id: number }) => c.id === carol).insight_id).toBe(added.json().insightId);
  });

  it("reports a git host error instead of failing silently", async () => {
    const { db, call } = await panel({ listMrDiscussionThreads: async () => { throw new Error("401 Unauthorized"); } });
    const projectId = upsertProject(db, { host: "git.example.com", id: 42, pathWithNamespace: "g/app", name: "app" });
    const mr = upsertMergeRequest(db, { projectId, mrIid: 7, authorUsername: "alice", sha: "s", title: "fix", mergedAt: null, source: "live" });
    insertFindingDiscussion(db, { mergeRequestId: mr.id, discussionId: "d1", category: "security", severity: "major", issue: "x", postedNoteId: 100 });
    const res = await call("POST", `/api/reviews/${mr.id}/sync-replies`);
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toContain("401 Unauthorized");
  });
});
