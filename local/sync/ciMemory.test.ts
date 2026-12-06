import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { memoryFile, memoryNotesForPrompt, memoryProjectDir } from "../../src/memoryRepo.js";
import { openDb } from "../db/client.js";
import { insertCorrection, insertInsight, upsertMergeRequest, upsertProject } from "../db/repo.js";
import { exportRecords, projectKey, sourceProjectDir } from "./records.js";

// CI reads what local sync writes, with its own narrow schema: this keeps the two in step.
describe("memory repo, as CI reads it", () => {
  const HOST = "git.corp.io:8443";
  const dir = mkdtempSync(join(tmpdir(), "yolont-ci-mem-"));
  const db = openDb(":memory:");
  const app = upsertProject(db, { host: HOST, id: 1, pathWithNamespace: "G/App", name: "app" });
  const other = upsertProject(db, { host: HOST, id: 2, pathWithNamespace: "g/other", name: "other" });
  const mr = (projectId: number, iid: number, author: string) => upsertMergeRequest(db, { projectId, mrIid: iid, authorUsername: author, sha: "s", title: "t", mergedAt: null, source: "live" }).id;
  const aliceApp = mr(app, 1, "alice");
  const bobApp = mr(app, 2, "bob");
  const aliceOther = mr(other, 3, "alice");

  insertCorrection(db, { mergeRequestId: aliceApp, category: "security", originalScore: 40, correctedScore: 90, reason: "the token is a test fixture" });
  insertCorrection(db, { mergeRequestId: bobApp, category: "conventions", originalScore: 50, correctedScore: 80, reason: "bob's, not alice's" });
  insertCorrection(db, { mergeRequestId: aliceOther, category: "conventions", originalScore: 50, correctedScore: 80, reason: "other project" });
  insertInsight(db, { authorUsername: "alice", host: HOST, projectId: app, category: null, insightText: "alice forgets null checks", evidenceMrIds: [aliceApp] });
  insertInsight(db, { authorUsername: null, host: HOST, projectId: null, category: null, insightText: "team: prefer early returns", evidenceMrIds: [aliceOther] });
  insertInsight(db, { authorUsername: "alice", host: HOST, projectId: other, category: null, insightText: "only for g/other", evidenceMrIds: [aliceOther] });
  exportRecords(db, { dir, name: "acme", member: "ma", projects: new Set([projectKey(HOST, "g/app"), projectKey(HOST, "g/other")]) });

  it("finds the project folder local sync writes", () => {
    expect(memoryProjectDir(dir, HOST, "G/App")).toBe(sourceProjectDir(dir, projectKey(HOST, "g/app")));
    writeFileSync(join(memoryProjectDir(dir, HOST, "g/app"), "conventions.md"), "# team rules\n");
    expect(memoryFile(memoryProjectDir(dir, HOST, "g/app"), "conventions.md")).toMatch(/conventions\.md$/);
    expect(memoryFile(memoryProjectDir(dir, HOST, "g/app"), "zones.yaml")).toBeNull();
    writeFileSync(join(memoryProjectDir(dir, HOST, "g/app"), "policy.yml"), "version: 1\n");
    expect(memoryFile(memoryProjectDir(dir, HOST, "g/app"), "policy.yml")).toMatch(/policy\.yml$/);
    expect(() => memoryProjectDir(dir, HOST, "g/../../etc")).toThrow();
  });

  it("gives this author's corrections and insights for this project, plus host-wide team insights", () => {
    const notes = memoryNotesForPrompt(dir, HOST, "g/app", "Alice");
    expect(notes).toContain("alice forgets null checks");
    expect(notes).toContain("team: prefer early returns"); // filed under g/other, applies to the whole host
    expect(notes).toContain("[security] was scored 40, human corrected to 90: the token is a test fixture");
    expect(notes).not.toContain("bob's");
    expect(notes).not.toContain("other project");
    expect(notes).not.toContain("only for g/other");
  });

  it("is empty for a host or author with no memory", () => {
    expect(memoryNotesForPrompt(dir, "github.com", "o/r", "alice")).toBe("");
    expect(memoryNotesForPrompt(dir, HOST, "g/app", "carol")).toContain("team: prefer early returns");
  });
});
