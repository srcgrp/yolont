import { describe, expect, it } from "vitest";
import { openDb } from "./client.js";
import type { ForgeClient } from "../../src/forge/types.js";
import { syncFindingDecision } from "../review/syncDecision.js";
import { addFindingTag, deleteFindingVote, getFindingThread, removeFindingTag, upsertFindingVote } from "./repo.js";

function seed() {
  const db = openDb(":memory:");
  db.exec(`
    INSERT INTO projects (id, path_with_namespace, name, forge_host, forge_project_id) VALUES (1, 'g/p', 'p', 'gl.test', '1');
    INSERT INTO merge_requests (id, project_id, mr_iid, author_username, sha, title, source) VALUES (1, 1, 7, 'dev', 'abc', 't', 'live');
    INSERT INTO scores (merge_request_id, scored_at, final_score, category_scores_json, findings_json, source)
      VALUES (1, '2026-01-01', 70, '{"security":60}', '[]', 'llm_live');
    INSERT INTO findings (id, merge_request_id, category, severity, issue, file, line) VALUES (1, 1, 'security', 'major', 'sql inj', 'a.ts', 10);
    INSERT INTO finding_discussions (id, merge_request_id, discussion_id, category, severity, issue, file, line, posted_note_id)
      VALUES (1, 1, 'd1', 'security', 'major', 'sql inj', 'a.ts', 10, 100);
    INSERT INTO finding_responses (finding_discussion_id, note_id, author_username, body, created_at) VALUES (1, 101, 'dev', 'input is an enum', '2026-01-02');
    INSERT INTO human_review_comments (merge_request_id, author_username, body, file, line, created_at) VALUES
      (1, 'dev', 'input is an enum', 'a.ts', 10, '2026-01-02'),  -- same reply re-mined by backfill
      (1, 'rev', 'near', 'a.ts', 14, '2026-01-03'),
      (1, 'rev', 'far', 'a.ts', 30, '2026-01-03'),
      (1, 'rev', 'other file', 'b.ts', 10, '2026-01-03');
  `);
  return db;
}

describe("finding thread + vote", () => {
  it("links exact replies and fuzzy nearby comments, deduping re-mined replies", () => {
    const db = seed();
    const t = getFindingThread(db, { merge_request_id: 1, file: "a.ts", line: 10, issue: "sql inj" });
    expect(t.replies.map((r) => r.body)).toEqual(["input is an enum"]);
    expect(t.nearby.map((c) => c.body)).toEqual(["near"]);
  });

  it("👎 refunds the severity penalty and writes a project-wide insight quoting the reply", () => {
    const db = seed();
    upsertFindingVote(db, 1, { vote: "down", note: "agreed", adjustScore: true });
    const c = db.prepare(`SELECT original_score, corrected_score FROM corrections`).get() as { original_score: number; corrected_score: number };
    expect(c).toEqual({ original_score: 60, corrected_score: 68 }); // major = 8
    const i = db.prepare(`SELECT author_username, insight_text FROM insights`).get() as { author_username: string | null; insight_text: string };
    expect(i.author_username).toBeNull();
    expect(i.insight_text).toContain("input is an enum");
  });

  it("👍 writes an author-scoped insight", () => {
    const db = seed();
    upsertFindingVote(db, 1, { vote: "up", note: "real", adjustScore: false });
    const i = db.prepare(`SELECT author_username FROM insights`).get() as { author_username: string };
    expect(i.author_username).toBe("dev");
  });
});

describe("GitLab decision sync", () => {
  function fakeClient() {
    const calls: string[] = [];
    let nextId = 500;
    const client = {
      upsertDiscussionReply: async (_p: number, _m: number, _d: string, body: string, noteId?: number | null) => {
        calls.push(`${noteId ? `edit ${noteId}` : "add"}: ${body}`);
        return noteId ?? nextId++;
      },
      deleteDiscussionReply: async (_p: number, _m: number, _d: string, noteId: number) => void calls.push(`delete ${noteId}`),
      resolveDiscussion: async (_p: number, _m: number, _d: string, resolved: boolean) => void calls.push(`resolve ${resolved}`),
    };
    return { calls, client: client as unknown as ForgeClient };
  }

  it("posts once, edits in place, resolves on 👎, reopens and deletes on undo", async () => {
    const db = seed();
    const { calls, client } = fakeClient();

    upsertFindingVote(db, 1, { vote: "down", note: "fair", adjustScore: false });
    expect(await syncFindingDecision(db, (host) => (expect(host).toBe("gl.test"), client), 1, null)).toEqual({ synced: true });
    addFindingTag(db, 1, "security");
    await syncFindingDecision(db, () => client, 1, "down");
    deleteFindingVote(db, 1);
    await syncFindingDecision(db, () => client, 1, "down");
    removeFindingTag(db, 1, "security");
    await syncFindingDecision(db, () => client, 1, null);

    expect(calls).toEqual([
      "add: ↩️ **Finding withdrawn — the contributor was right.** fair",
      "resolve true",
      "edit 500: ↩️ **Finding withdrawn — the contributor was right.** fair\n\n🏷️ `security`",
      "resolve true",
      "edit 500: 🏷️ `security`",
      "resolve false",
      "delete 500",
    ]);
  });

  it("skips findings without a thread and records GitLab failures for retry", async () => {
    const db = seed();
    db.exec(`INSERT INTO findings (id, merge_request_id, severity, issue) VALUES (2, 1, 'minor', 'no thread')`);
    const { client } = fakeClient();
    expect(await syncFindingDecision(db, () => client, 2, null)).toEqual({ synced: false });

    addFindingTag(db, 1, "style");
    const failing = { upsertDiscussionReply: async () => Promise.reject(new Error("403 Forbidden")) } as unknown as ForgeClient;
    expect(await syncFindingDecision(db, () => failing, 1, null)).toEqual({ synced: false, error: "403 Forbidden" });
    const row = db.prepare(`SELECT decision_sync_error FROM finding_discussions WHERE id = 1`).get() as { decision_sync_error: string };
    expect(row.decision_sync_error).toBe("403 Forbidden");
  });

  it("retry after a resolve failure edits the posted reply instead of adding a second", async () => {
    const db = seed();
    const { calls, client } = fakeClient();
    let failResolve = true;
    const flaky = Object.assign(Object.create(client as object), {
      resolveDiscussion: async (...args: [number, number, string, boolean]) => {
        if (failResolve) {
          failResolve = false;
          throw new Error("cannot resolve");
        }
        return (client as unknown as { resolveDiscussion: (...a: typeof args) => Promise<void> }).resolveDiscussion(...args);
      },
    }) as ForgeClient;

    upsertFindingVote(db, 1, { vote: "down", note: "fair", adjustScore: false });
    expect((await syncFindingDecision(db, () => flaky, 1, null)).error).toBe("cannot resolve");
    expect(await syncFindingDecision(db, () => flaky, 1, "down")).toEqual({ synced: true });
    expect(calls.filter((c) => c.startsWith("add")).length).toBe(1);
    expect(calls.at(-2)).toMatch(/^edit 500:/);
  });
});
