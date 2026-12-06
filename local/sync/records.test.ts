import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openDb } from "../db/client.js";
import { addFindingTag, deleteCorrection, insertCorrection, insertFindingDiscussion, insertFindingResponse, listFindingsForMr, listInsights, upsertFindingVote, upsertMergeRequest, upsertProject, upsertScore } from "../db/repo.js";
import { exportRecords, importRecords, projectKey, sourceProjectDir, type SyncScope } from "./records.js";

const WORK = projectKey("git.corp.io", "g/app");
const base = [
  { name: "conventions", score: 50, weight: 50, available: true },
  { name: "tests", score: 50, weight: 50, available: true },
];

/** A review of g/app !1 in `db`, scored at `at`. */
function review(db: DatabaseSync, at: string, host = "git.corp.io", path = "g/app"): number {
  const projectId = upsertProject(db, { host, id: path === "g/app" ? 1 : 2, pathWithNamespace: path, name: path });
  const mr = upsertMergeRequest(db, { projectId, mrIid: 1, authorUsername: "alice", sha: "s", title: "t", mergedAt: null, source: "live" }).id;
  upsertScore(db, { mergeRequestId: mr, scoredAt: at, finalScore: 50, categoryScores: { conventions: 50, tests: 50 }, findings: [{ category: "conventions", severity: "major", issue: "bad name", file: "a.ts", line: 3 }], source: "llm_live", base });
  return mr;
}

const finalScore = (db: DatabaseSync) => (db.prepare(`SELECT final_score FROM scores`).get() as { final_score: number } | undefined)?.final_score;

function team() {
  const dir = mkdtempSync(join(tmpdir(), "yolont-src-"));
  const scope = (member: string, projects = [WORK]): SyncScope => ({ dir, name: "acme", member, projects: new Set(projects) });
  return { dir, scope, a: openDb(":memory:"), b: openDb(":memory:") };
}

describe("team sync records", () => {
  it("A shares a review, B sees it; B's correction changes A's total", () => {
    const { a, b, scope } = team();
    const mrA = review(a, "2026-11-01T00:00:00.000Z");
    a.exec(`UPDATE scores SET change_type = 'refactor'`);
    expect(exportRecords(a, scope("ma")).written).toHaveLength(1);
    expect(importRecords(b, scope("mb"))).toMatchObject({ imported: 1, rejected: [] });
    expect(finalScore(b)).toBe(50);
    expect(b.prepare(`SELECT change_type FROM scores`).get()).toEqual({ change_type: "refactor" });
    expect(listFindingsForMr(b, (b.prepare(`SELECT id FROM merge_requests`).get() as { id: number }).id)).toHaveLength(1);

    const mrB = (b.prepare(`SELECT id FROM merge_requests`).get() as { id: number }).id;
    insertCorrection(b, { mergeRequestId: mrB, category: "conventions", originalScore: 50, correctedScore: 90, reason: "fine" });
    exportRecords(b, scope("mb"));
    importRecords(a, scope("ma"));
    expect(finalScore(a)).toBe(70);
    void mrA;
  });

  it("keeps a correction's original time, so it only applies to the review it was made on", () => {
    const { a, b, scope } = team();
    review(a, "2026-11-10T00:00:00.000Z");
    exportRecords(a, scope("ma"));
    importRecords(b, scope("mb"));
    const mrB = (b.prepare(`SELECT id FROM merge_requests`).get() as { id: number }).id;
    insertCorrection(b, { mergeRequestId: mrB, category: "tests", originalScore: 50, correctedScore: 0, reason: "old" });
    b.prepare(`UPDATE corrections SET created_at = '2026-11-01T00:00:00.000Z'`).run(); // made before this review
    exportRecords(b, scope("mb"));
    importRecords(a, scope("ma"));
    expect((a.prepare(`SELECT created_at FROM corrections`).get() as { created_at: string }).created_at).toBe("2026-11-01T00:00:00.000Z");
    expect(finalScore(a)).toBe(50);
  });

  it("deleting a shared record removes it for the team after a clean pull", () => {
    const { a, b, scope } = team();
    const mr = review(a, "2026-11-01T00:00:00.000Z");
    const cid = insertCorrection(a, { mergeRequestId: mr, category: "conventions", originalScore: 50, correctedScore: 100, reason: "x" });
    exportRecords(a, scope("ma"));
    importRecords(b, scope("mb"), true);
    expect(finalScore(b)).toBe(75);
    deleteCorrection(a, cid);
    expect(exportRecords(a, scope("ma")).deleted).toHaveLength(1);
    expect(importRecords(b, scope("mb"), true).removed).toBe(1);
    expect(finalScore(b)).toBe(50);
  });

  it("a fresh DB for the same member restores its records instead of deleting them", () => {
    const { a, scope, dir } = team();
    review(a, "2026-11-01T00:00:00.000Z");
    exportRecords(a, scope("ma"));
    const fresh = openDb(":memory:");
    expect(exportRecords(fresh, scope("ma")).deleted).toEqual([]);
    expect(importRecords(fresh, scope("ma"), true).restored).toBe(1);
    expect((fresh.prepare(`SELECT origin FROM scores`).get() as { origin: string | null }).origin).toBeNull();
    // Still the member's own: nothing to rewrite, nothing deleted.
    expect(exportRecords(fresh, scope("ma"))).toEqual({ written: [], deleted: [] });
    expect(readdirSync(join(sourceProjectDir(dir, WORK), "records", "ma"))).toHaveLength(1);
  });

  it("an untyped review's file has no changeType key, so old files aren't rewritten", () => {
    const { a, scope, dir } = team();
    review(a, "2026-11-01T00:00:00.000Z");
    exportRecords(a, scope("ma"));
    const [file] = readdirSync(join(sourceProjectDir(dir, WORK), "records", "ma"));
    expect(readFileSync(join(sourceProjectDir(dir, WORK), "records", "ma", file!), "utf8")).not.toContain("changeType");
    expect(exportRecords(a, scope("ma")).written).toEqual([]);
  });

  it("never exports a project that isn't bound, even if the team manifest lists it", () => {
    const { a, scope, dir } = team();
    review(a, "2026-11-01T00:00:00.000Z", "github.com", "me/personal");
    // The caller passes only projects bound in both the manifest and the user's own config.
    expect(exportRecords(a, scope("ma", [WORK])).written).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("newest review per MR wins; a teammate never overwrites your own row by uid", () => {
    const { a, b, scope } = team();
    review(a, "2026-11-01T00:00:00.000Z");
    review(b, "2026-11-05T00:00:00.000Z");
    b.prepare(`UPDATE scores SET final_score = 99`).run();
    exportRecords(a, scope("ma"));
    exportRecords(b, scope("mb"));
    expect(importRecords(b, scope("mb")).imported).toBe(0); // B's is newer: kept
    expect(importRecords(a, scope("ma")).imported).toBe(1); // A takes B's newer review
    expect((a.prepare(`SELECT origin FROM scores`).get() as { origin: string }).origin).toBe("acme");
    // A's old review is no longer A's row, so its file goes.
    expect(exportRecords(a, scope("ma")).deleted).toHaveLength(1);
  });

  it("syncs votes, tags and insights with their links", () => {
    const { a, b, scope } = team();
    const mr = review(a, "2026-11-01T00:00:00.000Z");
    const fid = listFindingsForMr(a, mr)[0]!.id;
    upsertFindingVote(a, fid, { vote: "down", note: "false positive", adjustScore: false });
    addFindingTag(a, fid, "style");
    exportRecords(a, scope("ma"));
    expect(importRecords(b, scope("mb")).rejected).toEqual([]);
    const v = b.prepare(`SELECT vote, insight_id FROM finding_votes`).get() as { vote: string; insight_id: number };
    expect(v.vote).toBe("down");
    expect(listInsights(b, { host: "git.corp.io" }).map((i) => i.id)).toEqual([v.insight_id]);
    expect(b.prepare(`SELECT tag FROM finding_tags`).all()).toEqual([{ tag: "style" }]);
    // Importing twice changes nothing.
    expect(importRecords(b, scope("mb")).imported).toBe(0);
  });

  it("re-reviewing an MR a teammate reviewed makes the review yours, and it's shared", () => {
    const { a, b, scope } = team();
    review(a, "2026-11-01T00:00:00.000Z");
    exportRecords(a, scope("ma"));
    importRecords(b, scope("mb"));
    review(b, "2026-11-09T00:00:00.000Z"); // B reviews the same MR again
    expect((b.prepare(`SELECT origin, uid FROM scores`).get() as { origin: string | null; uid: string | null })).toEqual({ origin: null, uid: null });
    expect(exportRecords(b, scope("mb")).written).toHaveLength(1);
    expect(importRecords(b, scope("mb")).imported).toBe(0); // A's older file doesn't overwrite it
    importRecords(a, scope("ma"));
    expect((a.prepare(`SELECT scored_at, origin FROM scores`).get() as { scored_at: string; origin: string }).origin).toBe("acme");
  });

  it("a pull-only import doesn't bring back what you deleted; the next export removes it", () => {
    const { a, scope } = team();
    const mr = review(a, "2026-11-01T00:00:00.000Z");
    const cid = insertCorrection(a, { mergeRequestId: mr, category: null, originalScore: 50, correctedScore: 80, reason: "x" });
    exportRecords(a, scope("ma"));
    deleteCorrection(a, cid);
    expect(importRecords(a, scope("ma"), true).restored).toBe(0);
    expect(a.prepare(`SELECT COUNT(*) AS n FROM corrections`).get()).toEqual({ n: 0 });
    expect(exportRecords(a, scope("ma")).deleted).toHaveLength(1);
  });

  it("rejects files that don't belong where they sit", () => {
    const { a, b, scope, dir } = team();
    review(a, "2026-11-01T00:00:00.000Z");
    exportRecords(a, scope("ma"));
    const ownDir = join(sourceProjectDir(dir, WORK), "records", "ma");
    const [file] = readdirSync(ownDir);
    // Someone files a record under another member's folder / garbage JSON.
    const other = join(sourceProjectDir(dir, WORK), "records", "mallory");
    mkdirSync(other, { recursive: true });
    copyFileSync(join(ownDir, file!), join(other, file!));
    writeFileSync(join(other, "junk.json"), "{not json");
    expect(importRecords(b, scope("mb")).rejected).toHaveLength(2);
  });
});

describe("posted finding threads and their replies", () => {
  it("travel with the review: teammates see the thread and replies, read-only, and later replies follow", () => {
    const { a, b, scope, dir } = team();
    const mr = review(a, "2026-01-01T00:00:00Z");
    insertFindingDiscussion(a, { mergeRequestId: mr, discussionId: "abc123", category: "conventions", severity: "major", issue: "bad name", file: "a.ts", line: 3, postedNoteId: 10 });
    const fd = (a.prepare("SELECT id FROM finding_discussions").get() as { id: number }).id;
    insertFindingResponse(a, { findingDiscussionId: fd, noteId: 11, authorUsername: "alice", body: "fixed", createdAt: "2026-01-02T00:00:00Z" });
    exportRecords(a, scope("ma"));
    importRecords(b, scope("mb"));
    const bMr = (b.prepare("SELECT id FROM merge_requests").get() as { id: number }).id;
    const [f] = listFindingsForMr(b, bMr);
    expect(f).toMatchObject({ has_thread: true, own_thread: false, replies: [{ author_username: "alice", body: "fixed" }] });

    // Only a new reply: the score is unchanged, the reply must still arrive.
    insertFindingResponse(a, { findingDiscussionId: fd, noteId: 12, authorUsername: "alice", body: "and tested", createdAt: "2026-01-03T00:00:00Z" });
    expect(exportRecords(a, scope("ma")).written).toHaveLength(1);
    importRecords(b, scope("mb"));
    expect(listFindingsForMr(b, bMr)[0]!.replies.map((r) => r.body)).toEqual(["fixed", "and tested"]);
    // b re-reviews: its newer review replaces a's score, and its file now carries a's thread.
    upsertScore(b, { mergeRequestId: bMr, scoredAt: "2026-01-05T00:00:00Z", finalScore: 80, categoryScores: { conventions: 80, tests: 80 }, findings: [{ category: "tests", severity: "minor", issue: "new one", file: "b.ts", line: 1 }], source: "llm_live", base });
    exportRecords(b, scope("mb"));
    importRecords(a, scope("ma"));
    expect(a.prepare("SELECT origin FROM scores").get()).toMatchObject({ origin: "acme" });
    // a's thread came back unchanged: still a's own (votes may post on it), replies intact.
    const back = listFindingsForMr(a, mr).find((x) => x.issue === "bad name")!;
    expect(back).toMatchObject({ own_thread: true });
    expect(back.replies).toHaveLength(2);
    // A fresh teammate who only sees b's newer review still gets a's thread and replies.
    expect(exportRecords(a, scope("ma")).deleted).toHaveLength(1); // a's review file goes: b's replaced it
    const c = openDb(":memory:");
    importRecords(c, scope("mc"));
    expect(c.prepare("SELECT count(*) AS n FROM finding_responses").get()).toEqual({ n: 2 });
  });

  it("rejects a thread id that isn't a forge id; an old record without threads still imports", () => {
    const { a, b, scope, dir } = team();
    review(a, "2026-01-01T00:00:00Z");
    exportRecords(a, scope("ma"));
    const file = readdirSync(join(sourceProjectDir(dir, WORK)), { recursive: true }).map(String).find((p) => p.endsWith(".json"))!;
    expect(importRecords(b, scope("mb")).imported).toBe(1);
    const path = join(sourceProjectDir(dir, WORK), file);
    const rec = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...rec, threads: [{ discussionId: "../../x", postedNoteId: 1, category: "c", severity: "major", file: null, line: null, issue: "i", replies: [] }] }));
    expect(importRecords(openDb(":memory:"), scope("mc")).rejected).toHaveLength(1);
  });
});
