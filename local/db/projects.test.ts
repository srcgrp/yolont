import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openDb } from "./client.js";
import { findProjectId, stampLegacyProjectHost, upsertMergeRequest, upsertProject } from "./repo.js";

describe("projects keyed by forge host", () => {
  it("same forge id on two hosts is two projects; re-upsert keeps the id", () => {
    const db = openDb(":memory:");
    const a = upsertProject(db, { host: "https://gitlab.com", id: 7, pathWithNamespace: "g/p", name: "p" });
    const b = upsertProject(db, { host: "github.com", id: 7, pathWithNamespace: "g/p", name: "p" });
    expect(a).not.toBe(b);
    expect(upsertProject(db, { host: "GITLAB.com", id: 7, pathWithNamespace: "g/renamed", name: "p" })).toBe(a);
    expect(findProjectId(db, "github.com", "7")).toBe(b);
    // MR !1 in each project doesn't collide either.
    const mr = (projectId: number) => upsertMergeRequest(db, { projectId, mrIid: 1, authorUsername: "u", sha: "s", title: "t", mergedAt: null, source: "live" }).id;
    expect(mr(a)).not.toBe(mr(b));
  });

  it("migrates a pre-Yolont DB in place: id kept as forge id, host stamped once, no duplicate on next upsert", () => {
    const path = join(mkdtempSync(join(tmpdir(), "yolont-db-")), "old.db");
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE projects (id INTEGER PRIMARY KEY, path_with_namespace TEXT NOT NULL, name TEXT NOT NULL); INSERT INTO projects VALUES (123, 'g/app', 'app');");
    old.close();

    const db = openDb(path);
    expect(stampLegacyProjectHost(db, "https://git.example.com")).toBe(1);
    expect(stampLegacyProjectHost(db, "https://git.example.com")).toBe(0);
    expect(upsertProject(db, { host: "git.example.com", id: 123, pathWithNamespace: "g/app", name: "app" })).toBe(123);
    expect((db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n).toBe(1);
  });
});
