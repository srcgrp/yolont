import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/config.js";
import { openDb } from "../db/client.js";
import { upsertMergeRequest, upsertProject, upsertScore } from "../db/repo.js";
import { userProjectDir } from "../paths.js";
import { projectKey, sourceProjectDir } from "./records.js";
import { addSource, checkSource, getSource, projectSettingsDir, pullSource, readManifest, shareProject, sourceDir, syncSource } from "./source.js";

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
