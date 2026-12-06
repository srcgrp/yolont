import { describe, expect, it } from "vitest";
import { openDb } from "./client.js";
import { deleteCorrection, insertCorrection, updateCorrection, upsertScore } from "./repo.js";

function seed() {
  const db = openDb(":memory:");
  db.exec(`
    INSERT INTO projects (id, path_with_namespace, name, forge_host, forge_project_id) VALUES (1, 'g/p', 'p', 'gl.test', '1');
    INSERT INTO merge_requests (id, project_id, mr_iid, author_username, sha, title, source) VALUES (1, 1, 7, 'dev', 'abc', 't', 'live');
  `);
  // conventions 60 (w30), security 100 (w10), tests unavailable (w60) → total 70.
  upsertScore(db, {
    mergeRequestId: 1,
    scoredAt: "2026-01-01T00:00:00.000Z",
    finalScore: 70,
    categoryScores: { conventions: 60, security: 100, tests: 50 },
    findings: [],
    source: "llm_live",
    base: [
      { name: "conventions", score: 60, weight: 30, available: true },
      { name: "security", score: 100, weight: 10, available: true },
      { name: "tests", score: 50, weight: 60, available: false },
    ],
  });
  return db;
}

const total = (db: ReturnType<typeof openDb>) =>
  db.prepare("SELECT final_score, category_scores_json FROM scores WHERE merge_request_id = 1").get() as { final_score: number; category_scores_json: string };

describe("refreshScores", () => {
  it("recomputes the total on every correction insert/update/delete", () => {
    const db = seed();
    expect(total(db).final_score).toBe(70);

    const id = insertCorrection(db, { mergeRequestId: 1, category: "conventions", originalScore: 60, correctedScore: 100, reason: "fine" });
    expect(total(db).final_score).toBe(100);
    expect(JSON.parse(total(db).category_scores_json).conventions).toBe(100);

    updateCorrection(db, id, { category: "conventions", correctedScore: 80, reason: "mostly fine", correctedNote: null });
    expect(total(db).final_score).toBe(85);

    const overall = insertCorrection(db, { mergeRequestId: 1, category: null, originalScore: 85, correctedScore: 40, reason: "no" });
    expect(total(db).final_score).toBe(40);
    deleteCorrection(db, overall);
    deleteCorrection(db, id);
    expect(total(db).final_score).toBe(70);
  });

  it("ignores corrections made before a re-review", () => {
    const db = seed();
    db.exec(`INSERT INTO corrections (merge_request_id, category, original_score, corrected_score, reason, created_at)
             VALUES (1, 'conventions', 60, 0, 'old review', '2025-12-31T00:00:00.000Z')`);
    insertCorrection(db, { mergeRequestId: 1, category: "security", originalScore: 100, correctedScore: 100, reason: "touch" });
    expect(total(db).final_score).toBe(70);
  });
});

describe("verification tiers and rejected findings (PRD 03)", () => {
  it("stores each finding's tier (updated on re-review, same row) and the rejected list", () => {
    const db = seed();
    const save = (tier: string, rejected?: Parameters<typeof upsertScore>[1]["rejected"]) =>
      upsertScore(db, { mergeRequestId: 1, scoredAt: "2026-01-02T00:00:00.000Z", finalScore: 90, categoryScores: {}, findings: [{ category: "conventions", severity: "minor", file: "a.ts", line: 1, issue: "naming", tier }], source: "llm_live", base: [], rejected });
    save("nit", [{ category: "security", severity: "major", file: "a.ts", line: 2, issue: "made up", reasons: ["not in the diff"] }]);
    const row = () => db.prepare("SELECT id, tier FROM findings WHERE issue = 'naming'").get() as { id: number; tier: string };
    const first = row();
    expect(first.tier).toBe("nit");
    expect(JSON.parse((db.prepare("SELECT rejected_json FROM scores").get() as { rejected_json: string }).rejected_json)).toMatchObject([{ issue: "made up", reasons: ["not in the diff"] }]);
    save("important");
    expect(row()).toEqual({ id: first.id, tier: "important" });
    expect(db.prepare("SELECT rejected_json FROM scores").get()).toEqual({ rejected_json: null });
  });
});
