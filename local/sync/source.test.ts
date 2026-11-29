import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/config.js";
import { openDb } from "../db/client.js";
import { insertCorrection, insertInsight, upsertMergeRequest, upsertProject, upsertScore } from "../db/repo.js";
import { buildAuthorHistorySummary } from "../memory/context.js";
import { userProjectDir } from "../paths.js";
import { exportRecords, projectKey, sourceProjectDir } from "./records.js";
import { addSource, checkSource, displayUrl, getSource, projectOwners, projectSettingsDir, pullSource, readManifest, shareProject, sourceDir, syncSource } from "./source.js";

// Everything here runs in vitest.setup.ts's sandbox config/data dirs, against a local bare repo.
const run = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
const tmp = mkdtempSync(join(tmpdir(), "ethos-git-"));
const bare = join(tmp, "team.git");
execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare]);
const KEY = projectKey("git.corp.io", "g/app");

/** A teammate's separate clone, driven by plain git. */
function teammate(): string {
  const dir = join(tmp, `mate-${Math.random().toString(36).slice(2)}`);
  execFileSync("git", ["clone", "--quiet", bare, dir]);
  return dir;
}

function review(db: ReturnType<typeof openDb>, issue = "bad name") {
  const projectId = upsertProject(db, { host: "git.corp.io", id: 1, pathWithNamespace: "g/app", name: "app" });
  const mr = upsertMergeRequest(db, { projectId, mrIid: 1, authorUsername: "alice", sha: "s", title: "t", mergedAt: null, source: "live" }).id;
  upsertScore(db, { mergeRequestId: mr, scoredAt: new Date().toISOString(), finalScore: 50, categoryScores: { c: 50 }, findings: [{ severity: "major", issue, file: "a.ts", line: 1 }], source: "llm_live", base: [{ name: "c", score: 50, weight: 100, available: true }] });
}

describe("team data repo (git)", () => {
  const db = openDb(":memory:");

  it("adds an empty repo, shares a project and moves its files in", async () => {
    mkdirSync(userProjectDir("git.corp.io", "g/app"), { recursive: true });
    writeFileSync(join(userProjectDir("git.corp.io", "g/app"), "conventions.md"), "# mine\n");
    await addSource("acme", bare, "Saeed");
    expect(loadConfig().member?.id).toMatch(/^saeed-[0-9a-f]{4}$/);
    expect(await shareProject("acme", "git.corp.io", "g/app")).toEqual({ copied: ["conventions.md"], kept: [] });
    expect(readManifest(sourceDir("acme")).has(KEY)).toBe(true);
    expect(projectSettingsDir("git.corp.io", "g/app")).toBe(sourceProjectDir(sourceDir("acme"), KEY));
    expect(projectSettingsDir("git.corp.io", "other/app")).toBe(userProjectDir("git.corp.io", "other/app"));
  });

  it("sends a review, and a teammate's push in between is merged, not lost", async () => {
    review(db);
    const mate = teammate();
    writeFileSync(join(mate, "NOTES.md"), "hi\n");
    run(mate, "add", "-A");
    run(mate, "commit", "--quiet", "-m", "mate");
    run(mate, "push", "--quiet");

    expect((await checkSource(db, getSource("acme"))).outgoing).toBeGreaterThan(0);
    const r = await syncSource(db, getSource("acme"));
    expect(r.sent).toBe(1);
    run(mate, "pull", "--quiet");
    expect(readdirSync(join(sourceProjectDir(mate, KEY), "records"))).toEqual([loadConfig().member!.id]);
    expect(existsSync(join(sourceDir("acme"), "NOTES.md"))).toBe(true);
    expect(await checkSource(db, getSource("acme"))).toMatchObject({ incoming: 0, outgoing: 0 });
  });

  it("sees the team's new commits, then pulls them", async () => {
    const mate = teammate();
    writeFileSync(join(sourceProjectDir(mate, KEY), "zones.yaml"), "zones: []\n");
    run(mate, "add", "-A");
    run(mate, "commit", "--quiet", "-m", "zones");
    run(mate, "push", "--quiet");
    expect((await checkSource(db, getSource("acme"))).incoming).toBe(1);
    await pullSource(db, getSource("acme"));
    expect(existsSync(join(projectSettingsDir("git.corp.io", "g/app"), "zones.yaml"))).toBe(true);
  });

  it("refuses to push anything gitleaks flags, and leaves the remote untouched", async () => {
    const before = run(bare, "rev-parse", "main");
    const fake = ["gh", "p_", "Zx81kQm2Lp0Rt7Ws4Vb6Nc9Hd3Fj5Ga1Ye8U"].join(""); // built at runtime: not a real token
    review(db, `token ${fake} in config`);
    await expect(syncSource(db, getSource("acme"))).rejects.toThrow(/Not sent: gitleaks flagged/);
    expect(run(bare, "rev-parse", "main")).toBe(before);
    expect(run(sourceDir("acme"), "status", "--porcelain")).toBe(""); // the blocked file was rolled back
    db.exec("DELETE FROM scores"); // drop the leaky review: sync works again
    await syncSource(db, getSource("acme"));
  });

  it("a conflicting edit of a shared file aborts cleanly with nothing lost", async () => {
    const mate = teammate();
    writeFileSync(join(sourceProjectDir(mate, KEY), "conventions.md"), "# theirs\n");
    run(mate, "commit", "--quiet", "-am", "theirs");
    run(mate, "push", "--quiet");
    const mine = join(projectSettingsDir("git.corp.io", "g/app"), "conventions.md");
    writeFileSync(mine, "# my edit\n");
    await expect(syncSource(db, getSource("acme"))).rejects.toThrow(/Couldn't merge the team's changes/);
    expect(readFileSync(mine, "utf8")).toBe("# my edit\n");
    expect(existsSync(join(sourceDir("acme"), ".git", "rebase-merge"))).toBe(false);
  });
});

describe("several team data repos", () => {
  const db = openDb(":memory:");

  it("a project belongs to one repo; another repo listing it can't write into it", async () => {
    const home = join(tmp, "home.git");
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", home]);
    await addSource("home", home);
    expect(() => getSource()).toThrow(/Several team data repos/);

    // Someone in the personal repo lists the company project too, and files a record for it.
    const dir = sourceDir("home");
    writeFileSync(join(dir, "ethos-source.yaml"), `projects:\n  - ${KEY}\n  - github.com/me/hobby\n`);
    const mallory = openDb(":memory:");
    review(mallory, "planted");
    exportRecords(mallory, { dir, name: "home", member: "mallory", projects: new Set([KEY]) });
    run(dir, "add", "-A");
    run(dir, "commit", "--quiet", "-m", "plant");

    const owner = projectOwners();
    expect([owner(KEY), owner("github.com/me/hobby"), owner("github.com/me/other")]).toEqual(["acme", "home", null]);
    expect((await pullSource(db, getSource("home"))).imported).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM scores`).get()).toEqual({ n: 0 });
  });

  it("host-wide memory from a repo is only used in that repo's projects", () => {
    const work = upsertProject(db, { host: "git.corp.io", id: 1, pathWithNamespace: "g/app", name: "app" }); // acme's
    const other = upsertProject(db, { host: "git.corp.io", id: 9, pathWithNamespace: "g/other", name: "other" }); // not shared
    const mr = upsertMergeRequest(db, { projectId: work, mrIid: 7, authorUsername: "alice", sha: "s", title: "t", mergedAt: null, source: "live" }).id;
    const alice = { host: "git.corp.io", username: "alice" };
    const team = insertInsight(db, { authorUsername: "alice", host: "git.corp.io", projectId: null, category: null, insightText: "TEAM HABIT", evidenceMrIds: [] });
    db.prepare(`UPDATE insights SET origin = 'acme' WHERE id = ?`).run(team);
    insertInsight(db, { authorUsername: "alice", host: "git.corp.io", projectId: null, category: null, insightText: "MY HABIT FROM ACME WORK", evidenceMrIds: [mr] });

    const inWork = buildAuthorHistorySummary(db, alice, work);
    expect(inWork).toContain("TEAM HABIT");
    expect(inWork).toContain("MY HABIT FROM ACME WORK");
    expect(buildAuthorHistorySummary(db, alice, other)).toBe("No local memory yet for this author.");

    // Pulled from 'home' before the project was shared through acme: no longer used.
    const stale = insertInsight(db, { authorUsername: "alice", host: "git.corp.io", projectId: work, category: null, insightText: "STALE HOME RULE", evidenceMrIds: [] });
    db.prepare(`UPDATE insights SET origin = 'home' WHERE id = ?`).run(stale);
    const c = insertCorrection(db, { mergeRequestId: mr, category: null, originalScore: 10, correctedScore: 90, reason: "STALE HOME REASON" });
    db.prepare(`UPDATE corrections SET origin = 'home' WHERE id = ?`).run(c);
    expect(buildAuthorHistorySummary(db, alice, work)).not.toMatch(/STALE HOME/);
  });

  it("never shows a token kept in a repo URL", () => {
    expect(displayUrl("https://oauth2:glpat-xyz@gitlab.com/t/data.git")).toBe("https://gitlab.com/t/data.git");
    expect(displayUrl("git@gitlab.com:t/data.git")).toBe("git@gitlab.com:t/data.git");
  });
});
