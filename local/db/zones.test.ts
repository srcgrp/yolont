import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { buildReviewPrompt } from "../../src/llm/provider.js";
import type { ZoneReport } from "../../src/zones/zones.js";
import { applyZoneMemory, FLAGGED_DANGER_ZONE_ID } from "../memory/context.js";
import { openDb } from "./client.js";
import { addFindingTag, hasLiveScore, listZoneHitsForMr, setZoneHitVote, upsertZoneHits } from "./repo.js";

const providers = { id: "root-providers", level: "red" as const, paths: ["src/providers/**"], why: "every render", watch_for: [] };

function seed() {
  const db = openDb(":memory:");
  db.exec(`
    INSERT INTO projects (id, path_with_namespace, name, forge_host, forge_project_id) VALUES (1, 'g/p', 'p', 'gl.test', '1');
    INSERT INTO merge_requests (id, project_id, mr_iid, author_username, sha, title, source) VALUES (1, 1, 7, 'dev', 'abc', 't', 'live');
    INSERT INTO findings (id, merge_request_id, category, severity, issue, file, line) VALUES (1, 1, 'correctness', 'major', 'fetch blocks first paint', 'src/boot.ts', 3);
  `);
  return db;
}

const report = (verdict: string): ZoneReport => ({
  zones: [providers],
  hits: [{ zone: providers, files: ["src/providers/Auth.tsx"] }],
  verdicts: [{ zone_id: "root-providers", impact: "high", verdict }],
});

describe("zone hits", () => {
  it("re-review overwrites the verdict but keeps the human vote", () => {
    const db = seed();
    upsertZoneHits(db, 1, report("adds fetch at mount"));
    const [hit] = listZoneHitsForMr(db, 1);
    setZoneHitVote(db, hit!.id, "down", "fetch is deferred");
    upsertZoneHits(db, 1, report("new verdict"));
    expect(listZoneHitsForMr(db, 1)).toMatchObject([{ verdict: "new verdict", vote: "down", vote_note: "fetch is deferred", files: ["src/providers/Auth.tsx"] }]);
  });

  it("drops unvoted zones a re-review no longer touches, keeps voted ones", () => {
    const db = seed();
    const store = { id: "store", level: "amber" as const, paths: ["src/store/**"], why: "", watch_for: [] };
    upsertZoneHits(db, 1, { ...report("x"), zones: [providers, store], hits: [...report("x").hits, { zone: store, files: ["src/store/a.ts"] }] });
    setZoneHitVote(db, listZoneHitsForMr(db, 1).find((h) => h.zone_id === "root-providers")!.id, "up", "");
    upsertZoneHits(db, 1, { zones: [providers, store], hits: [], verdicts: [] });
    expect(listZoneHitsForMr(db, 1).map((h) => h.zone_id)).toEqual(["root-providers"]);
  });

  it("a verdict-less run (zones-only backfill, failed LLM) keeps the stored verdict but refreshes files", () => {
    const db = seed();
    upsertZoneHits(db, 1, report("adds fetch at mount"));
    upsertZoneHits(db, 1, { ...report(""), hits: [{ zone: providers, files: ["src/providers/New.tsx"] }], verdicts: [] });
    expect(listZoneHitsForMr(db, 1)).toMatchObject([{ impact: "high", verdict: "adds fetch at mount", files: ["src/providers/New.tsx"] }]);
  });

  it("hasLiveScore marks MRs whose zones the live review owns", () => {
    const db = seed();
    expect(hasLiveScore(db, 1)).toBe(false);
    db.exec(`INSERT INTO scores (merge_request_id, scored_at, final_score, category_scores_json, findings_json, source) VALUES (1, 'x', 70, '{}', '[]', 'llm_live')`);
    expect(hasLiveScore(db, 1)).toBe(true);
  });
});

describe("applyZoneMemory", () => {
  it("turns danger-zone tagged files into a red zone for the next review, even with no zones file", () => {
    const db = seed();
    addFindingTag(db, 1, "danger-zone");
    expect(applyZoneMemory(db, 1, undefined, ["src/other.ts"])).toBeUndefined();

    const out = applyZoneMemory(db, 1, undefined, ["src/boot.ts", "src/other.ts"])!;
    expect(out.hits).toMatchObject([{ zone: { id: FLAGGED_DANGER_ZONE_ID, level: "red", watch_for: ["fetch blocks first paint"] }, files: ["src/boot.ts"] }]);
  });

  it("feeds past votes on a zone's verdicts into the next prompt", () => {
    const db = seed();
    upsertZoneHits(db, 1, report("adds fetch at mount"));
    setZoneHitVote(db, listZoneHitsForMr(db, 1)[0]!.id, "down", "fetch is deferred");

    const out = applyZoneMemory(db, 1, { ...report(""), verdicts: [] }, ["src/providers/Auth.tsx"])!;
    const prompt = buildReviewPrompt({ diff: "", truncated: false, conventions: "", categories: [], authorHistorySummary: "", zones: out.hits });
    expect(prompt).toContain(`rejected on !7: "adds fetch at mount" — fetch is deferred`);
  });
});

describe("finding_tags migration", () => {
  it("rebuilds an old finding_tags table so danger-zone becomes valid, keeping existing tags", () => {
    const path = join(mkdtempSync(join(tmpdir(), "prscore-")), "old.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE finding_tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id INTEGER NOT NULL,
  tag TEXT NOT NULL CHECK (tag IN ('security')),
  created_at TEXT NOT NULL DEFAULT 'x',
  UNIQUE (finding_id, tag)
);
INSERT INTO finding_tags (finding_id, tag) VALUES (1, 'security');`);
    old.close();

    const db = openDb(path);
    db.exec(`INSERT INTO projects (id, path_with_namespace, name, forge_host, forge_project_id) VALUES (1, 'g/p', 'p', 'gl.test', '1');
      INSERT INTO merge_requests (id, project_id, mr_iid, author_username, sha, title, source) VALUES (1, 1, 7, 'dev', 'abc', 't', 'live');
      INSERT INTO findings (id, merge_request_id, severity, issue) VALUES (1, 1, 'minor', 'x');`);
    addFindingTag(db, 1, "danger-zone");
    expect(db.prepare(`SELECT tag FROM finding_tags ORDER BY tag`).all()).toEqual([{ tag: "danger-zone" }, { tag: "security" }]);
  });
});
