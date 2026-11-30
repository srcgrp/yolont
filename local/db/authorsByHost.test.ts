import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { buildAuthorHistorySummary } from "../memory/context.js";
import { openDb } from "./client.js";
import { insertCorrection, insertInsight, listAuthorCorrections, listAuthors, listInsights, queryFindings, stampLegacyProjectHost, upsertMergeRequest, upsertProject } from "./repo.js";

/** alice on a company GitLab and alice on GitHub, one MR each. */
function twoAlices() {
  const db = openDb(":memory:");
  const work = upsertProject(db, { host: "git.corp.io", id: 1, pathWithNamespace: "g/app", name: "app" });
  const home = upsertProject(db, { host: "github.com", id: 1, pathWithNamespace: "alice/hobby", name: "hobby" });
  const mr = (projectId: number) => upsertMergeRequest(db, { projectId, mrIid: 1, authorUsername: "alice", sha: "s", title: "t", mergedAt: null, source: "live" }).id;
  return { db, work, home, workMr: mr(work), homeMr: mr(home) };
}

describe("authors keyed by (host, username)", () => {
  it("the same username on two hosts is two authors with separate data", () => {
    const { db, workMr } = twoAlices();
    expect(listAuthors(db)).toEqual([
      { host: "git.corp.io", username: "alice" },
      { host: "github.com", username: "alice" },
    ]);
    insertCorrection(db, { mergeRequestId: workMr, category: "conventions", originalScore: 40, correctedScore: 80, reason: "fine" });
    expect(listAuthorCorrections(db, { host: "git.corp.io", username: "alice" })).toHaveLength(1);
    expect(listAuthorCorrections(db, { host: "github.com", username: "alice" })).toHaveLength(0);
    expect(queryFindings(db, { author: { host: "github.com", username: "alice" } })).toEqual([]);
  });

  it("one host's memory never reaches a review on the other host", () => {
    const { db, work, home: homeProject, workMr } = twoAlices();
    insertInsight(db, { authorUsername: "alice", host: "git.corp.io", projectId: null, category: null, insightText: "COMPANY SECRET HABIT", evidenceMrIds: [workMr] });
    insertInsight(db, { authorUsername: null, host: "git.corp.io", projectId: work, category: null, insightText: "company project rule", evidenceMrIds: [workMr] });
    insertCorrection(db, { mergeRequestId: workMr, category: null, originalScore: 10, correctedScore: 90, reason: "company reason" });

    const home = buildAuthorHistorySummary(db, { host: "github.com", username: "alice" }, homeProject);
    expect(home).toBe("No local memory yet for this author.");
    expect(buildAuthorHistorySummary(db, { host: "git.corp.io", username: "alice" }, work)).toContain("COMPANY SECRET HABIT");
    // The panel's unfiltered Memory list still shows everything, labelled by host.
    expect(listInsights(db).map((i) => i.host)).toEqual(["git.corp.io", "git.corp.io"]);
  });

  it("insights with no known host stay out of review prompts", () => {
    const { db } = twoAlices();
    insertInsight(db, { authorUsername: "alice", host: null, projectId: null, category: null, insightText: "orphan", evidenceMrIds: [] });
    expect(listInsights(db, { host: "github.com", username: "alice" })).toEqual([]);
    expect(listInsights(db, { host: "git.corp.io", username: "alice" })).toEqual([]);
  });

  it("an old DB's insights get their host once legacy projects are stamped", () => {
    const path = join(mkdtempSync(join(tmpdir(), "yolont-db-")), "old.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE projects (id INTEGER PRIMARY KEY, path_with_namespace TEXT NOT NULL, name TEXT NOT NULL);
      INSERT INTO projects VALUES (123, 'g/app', 'app');
      CREATE TABLE insights (id INTEGER PRIMARY KEY AUTOINCREMENT, author_username TEXT, category TEXT, insight_text TEXT NOT NULL,
        evidence_mr_ids_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT 'x');
      INSERT INTO insights (author_username, insight_text, evidence_mr_ids_json) VALUES ('alice', 'old habit', '[]');`);
    old.close();

    const db = openDb(path);
    // Host unknown until the legacy project is stamped: not used for anyone's review yet.
    expect(listInsights(db, { host: "git.example.com", username: "alice" })).toEqual([]);
    stampLegacyProjectHost(db, "https://git.example.com");
    expect(listInsights(db, { host: "git.example.com", username: "alice" }).map((i) => i.insight_text)).toEqual(["old habit"]);
    db.close();
    // Re-opening (migrate runs again) is a no-op.
    expect(listInsights(openDb(path), { host: "git.example.com" })).toHaveLength(1);
  });

  it("takes the host from evidence MRs when they agree on one", () => {
    const { db, workMr, homeMr } = twoAlices();
    insertInsight(db, { authorUsername: "alice", host: null, projectId: null, category: null, insightText: "from work", evidenceMrIds: [workMr] });
    insertInsight(db, { authorUsername: "alice", host: null, projectId: null, category: null, insightText: "mixed", evidenceMrIds: [workMr, homeMr] });
    stampLegacyProjectHost(db, "https://unused.example");
    expect(listInsights(db).map((i) => [i.insight_text, i.host]).sort()).toEqual([
      ["from work", "git.corp.io"],
      ["mixed", null],
    ]);
  });
});
