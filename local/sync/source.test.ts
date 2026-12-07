import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/config.js";
import { openDb } from "../db/client.js";
import { insertCorrection, insertInsight, upsertMergeRequest, upsertProject, upsertScore } from "../db/repo.js";
import { buildAuthorHistorySummary } from "../memory/context.js";
import { userProjectDir } from "../paths.js";
import { exportRecords, projectKey, sourceProjectDir } from "./records.js";
import {
  addSource,
  checkSource,
  displayUrl,
  getSource,
  memberBranch,
  pendingToSend,
  projectOwners,
  projectSettingsDir,
  resetSource,
  pullSource,
  readManifest,
  removeSource,
  reviewMode,
  setReviewMode,
  setSending,
  shareProject,
  sourceDir,
  sourceFor,
  stopUsing,
  syncAll,
  syncSource,
  waitingForMerge,
  type RequestReview,
} from "./source.js";

// Everything here runs in vitest.setup.ts's sandbox config/data dirs, against local bare repos.
const run = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
const tmp = mkdtempSync(join(tmpdir(), "yolont-git-"));
const bareRepo = (name: string) => {
  const dir = join(tmp, `${name}.git`);
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", dir]);
  return dir;
};
const HOST = "git.corp.io";
const bare = bareRepo("frontend");
const KEY = projectKey(HOST, "g/app");

/** A teammate's (or maintainer's) separate clone, driven by plain git. */
function teammate(repo = bare): string {
  const dir = join(tmp, `mate-${Math.random().toString(36).slice(2)}`);
  execFileSync("git", ["clone", "--quiet", repo, dir]);
  return dir;
}

function review(db: ReturnType<typeof openDb>, issue = "bad name", path = "g/app", id = 1) {
  const projectId = upsertProject(db, { host: HOST, id, pathWithNamespace: path, name: path });
  const mr = upsertMergeRequest(db, { projectId, mrIid: 1, authorUsername: "alice", sha: "s", title: "t", mergedAt: null, source: "live" }).id;
  upsertScore(db, { mergeRequestId: mr, scoredAt: new Date().toISOString(), finalScore: 50, categoryScores: { c: 50 }, findings: [{ severity: "major", issue, file: "a.ts", line: 1 }], source: "llm_live", base: [{ name: "c", score: 50, weight: 100, available: true }] });
  return projectId;
}

/** Records what Yolont asked the git host to open. */
function fakeHost() {
  const calls: { branch: string; target: string; description: string }[] = [];
  const requestReview: RequestReview = async (_s, branch, target, description) => {
    calls.push({ branch, target, description });
    return { url: `https://${HOST}/team/frontend/-/merge_requests/1` };
  };
  return { calls, requestReview };
}

const branchOnRemote = (repo: string, branch: string) => run(repo, "branch", "--list", branch).trim() !== "";

describe("memory repo in review mode", () => {
  const db = openDb(":memory:");
  const host = fakeHost();
  const mine = () => memberBranch(loadConfig().member!.id);

  it("needs a host it can check, and a project only uses a repo on its own host", async () => {
    await expect(addSource("nohost", bare, "Saeed")).rejects.toThrow(/--host/);
    mkdirSync(userProjectDir(HOST, "g/app"), { recursive: true });
    writeFileSync(join(userProjectDir(HOST, "g/app"), "conventions.md"), "# mine\n");
    await addSource("frontend", bare, "Saeed", HOST);
    expect(loadConfig().member?.id).toMatch(/^saeed-[0-9a-f]{4}$/);
    expect(reviewMode(sourceDir("frontend"))).toBe(true);
    await expect(shareProject("frontend", "github.com", "me/hobby")).rejects.toThrow(/own git host/);
    expect(await shareProject("frontend", HOST, "g/app")).toEqual({ copied: ["conventions.md"], kept: [] });
    expect(readManifest(sourceDir("frontend")).has(KEY)).toBe(true);
    expect(projectSettingsDir(HOST, "g/app")).toBe(sourceProjectDir(sourceDir("frontend"), KEY));
    expect(projectSettingsDir(HOST, "other/app")).toBe(userProjectDir(HOST, "other/app"));
  });

  it("sends to your own branch and opens a merge request; main stays untouched", async () => {
    review(db);
    const before = run(bare, "rev-parse", "main");
    const r = await syncSource(db, getSource("frontend"), host);
    expect(r.sent).toBe(1);
    expect(run(bare, "rev-parse", "main")).toBe(before);
    expect(branchOnRemote(bare, mine())).toBe(true);
    expect(host.calls.at(-1)).toMatchObject({ branch: mine(), target: "main" });
    expect(host.calls.at(-1)!.description).toMatch(/review g\/app !1: score 50/);
    expect(r.review).toMatchObject({ branch: mine(), url: expect.stringContaining("merge_requests"), waiting: 3 }); // manifest + conventions + the review
    expect(await checkSource(db, getSource("frontend"))).toMatchObject({ incoming: 0, outgoing: 0, waiting: 3 });
    // A second sync with nothing new doesn't push again, but keeps the request up to date.
    const again = await syncSource(db, getSource("frontend"), host);
    expect(again.sent).toBe(0);
  });

  it("teammates' records count only once merged into main", async () => {
    // Mallory sends a record on her own branch: not merged, so it doesn't reach this machine.
    const mate = teammate();
    const other = openDb(":memory:");
    review(other, "mallory's finding");
    other.exec(`UPDATE scores SET scored_at = '2000-01-01T00:00:00.000Z'`); // older than ours: ours stays
    const otherMr = (other.prepare(`SELECT id FROM merge_requests`).get() as { id: number }).id;
    insertCorrection(other, { mergeRequestId: otherMr, category: null, originalScore: 50, correctedScore: 70, reason: "MALLORY SAYS" });
    run(mate, "checkout", "--quiet", "-b", "yolont/mallory");
    exportRecords(other, { dir: mate, name: "frontend", member: "mallory", projects: new Set([KEY]) });
    run(mate, "add", "-A");
    run(mate, "commit", "--quiet", "-m", "mallory");
    run(mate, "push", "--quiet", "origin", "yolont/mallory");
    expect((await pullSource(db, getSource("frontend"))).imported).toBe(0);

    // A maintainer merges both requests (and deletes the branches, as GitLab does).
    const maintainer = teammate();
    run(maintainer, "fetch", "--quiet");
    for (const b of ["yolont/mallory", mine()]) {
      run(maintainer, "merge", "--quiet", "--no-ff", "-m", `merge ${b}`, `origin/${b}`);
    }
    run(maintainer, "push", "--quiet", "origin", "main");
    run(maintainer, "push", "--quiet", "origin", "--delete", "yolont/mallory", mine());

    const r = await syncSource(db, getSource("frontend"), host);
    expect(r.imported).toBe(1); // her correction; her review is older than ours for the same MR, so ours stays
    expect(db.prepare(`SELECT reason, origin FROM corrections`).get()).toEqual({ reason: "MALLORY SAYS", origin: "frontend" });
    expect(r.review).toBeUndefined(); // everything of ours is merged
    expect(await checkSource(db, getSource("frontend"))).toMatchObject({ incoming: 0, outgoing: 0, waiting: 0 });
    expect(existsSync(join(sourceProjectDir(sourceDir("frontend"), KEY), "records", "mallory"))).toBe(true);
  });

  it("refuses to send anything gitleaks flags, and leaves the remote untouched", async () => {
    const heads = run(bare, "for-each-ref");
    const fake = ["gh", "p_", "Zx81kQm2Lp0Rt7Ws4Vb6Nc9Hd3Fj5Ga1Ye8U"].join(""); // built at runtime: not a real token
    review(db, `token ${fake} in config`);
    await expect(syncSource(db, getSource("frontend"), host)).rejects.toThrow(/Not sent: gitleaks flagged/);
    expect(run(bare, "for-each-ref")).toBe(heads);
    expect(run(sourceDir("frontend"), "status", "--porcelain")).toBe(""); // the blocked file was rolled back
    db.exec("DELETE FROM scores"); // drop the leaky review: sync works again
    await syncSource(db, getSource("frontend"), host);
  });

  it("overlapping syncs of one repo queue instead of fighting over git's lock", async () => {
    review(db, "queued");
    const src = getSource("frontend");
    const runs = await Promise.allSettled([syncSource(db, src, host), checkSource(db, src), syncSource(db, src, host), pullSource(db, src)]);
    expect(runs.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
    expect((runs[1] as PromiseFulfilledResult<{ error?: string }>).value.error).toBeUndefined();
    expect(await checkSource(db, src)).toMatchObject({ incoming: 0, outgoing: 0 });
  });

  it("keeps working after a squash merge of a branch that changed one file twice", async () => {
    review(db, "first version");
    await syncSource(db, getSource("frontend"), host);
    review(db, "second version"); // a re-review rewrites the same record file
    await syncSource(db, getSource("frontend"), host);
    const maintainer = teammate();
    run(maintainer, "fetch", "--quiet");
    run(maintainer, "merge", "--quiet", "--squash", `origin/${mine()}`);
    run(maintainer, "commit", "--quiet", "-m", "squashed");
    run(maintainer, "push", "--quiet", "origin", "main");
    run(maintainer, "push", "--quiet", "origin", "--delete", mine());
    const r = await syncSource(db, getSource("frontend"), host);
    expect(r.review).toBeUndefined();
    expect(await checkSource(db, getSource("frontend"))).toMatchObject({ incoming: 0, outgoing: 0, waiting: 0 });
  });

  it("a conflicting edit of a shared file aborts cleanly with nothing lost", async () => {
    const mate = teammate();
    writeFileSync(join(sourceProjectDir(mate, KEY), "conventions.md"), "# theirs\n");
    run(mate, "commit", "--quiet", "-am", "theirs");
    run(mate, "push", "--quiet");
    const file = join(projectSettingsDir(HOST, "g/app"), "conventions.md");
    writeFileSync(file, "# my edit\n");
    await expect(syncSource(db, getSource("frontend"), host)).rejects.toThrow(/Couldn't merge the team's changes/);
    expect(readFileSync(file, "utf8")).toBe("# my edit\n");
    expect(existsSync(join(sourceDir("frontend"), ".git", "rebase-merge"))).toBe(false);
    // The user resolves it (here: takes the team's version), and syncing works again.
    run(sourceDir("frontend"), "reset", "--quiet", "--hard", "origin/main");
    await syncSource(db, getSource("frontend"), host);
  });
});

describe("several memory repos: they switch, never mix", () => {
  const db = openDb(":memory:");

  it("a repo with review: false pushes straight to main", async () => {
    const solo = bareRepo("solo");
    await addSource("solo", solo, undefined, HOST);
    const dir = sourceDir("solo");
    writeFileSync(join(dir, "yolont-source.yaml"), "review: false\nprojects: []\n");
    run(dir, "commit", "--quiet", "-am", "direct");
    run(dir, "push", "--quiet");
    await shareProject("solo", HOST, "g/solo");
    review(db, "solo work", "g/solo", 5);
    const r = await syncSource(db, getSource("solo"));
    expect(r.sent).toBe(1);
    expect(r.review).toBeUndefined();
    expect(run(teammate(solo), "ls-files")).toContain("records/");
  });

  it("only the repo you chose counts; one listing your project binds nothing", async () => {
    expect(() => getSource()).toThrow(/Several memory repos/);
    // solo's manifest lists the frontend project too, and someone files a record for it there.
    const dir = sourceDir("solo");
    writeFileSync(join(dir, "yolont-source.yaml"), `review: false\nprojects:\n  - ${KEY}\n  - ${HOST}/g/solo\n  - ${HOST}/g/unbound\n`);
    const mallory = openDb(":memory:");
    review(mallory, "planted");
    exportRecords(mallory, { dir, name: "solo", member: "mallory", projects: new Set([KEY]) });
    run(dir, "add", "-A");
    run(dir, "commit", "--quiet", "-m", "plant");
    run(dir, "push", "--quiet");

    const owner = projectOwners();
    expect([owner(KEY), owner(`${HOST}/g/solo`), owner(`${HOST}/g/unbound`)]).toEqual(["frontend", "solo", null]);
    expect((await pullSource(db, getSource("solo"))).imported).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM scores s JOIN merge_requests mr ON mr.id = s.merge_request_id WHERE mr.project_id = (SELECT id FROM projects WHERE path_with_namespace = 'g/app')`).get()).toEqual({ n: 0 });
  });

  it("switching a project drops what came from the old repo", async () => {
    // g/solo's data came from solo; a teammate's imported row is tagged with it.
    const pid = review(db, "x", "g/solo", 5);
    const mr = (db.prepare(`SELECT id FROM merge_requests WHERE project_id = ?`).get(pid) as { id: number }).id;
    const c = insertCorrection(db, { mergeRequestId: mr, category: null, originalScore: 1, correctedScore: 2, reason: "theirs" });
    db.prepare(`UPDATE corrections SET origin = 'solo', uid = 'u-theirs' WHERE id = ?`).run(c);
    expect(stopUsing(db, HOST, "g/solo")).toBe("solo");
    expect(sourceFor(HOST, "g/solo")).toBeUndefined();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM corrections WHERE origin = 'solo'`).get()).toEqual({ n: 0 });
    await shareProject("frontend", HOST, "g/solo");
    expect(sourceFor(HOST, "g/solo")?.name).toBe("frontend");
  });

  it("after a switch, deleting a record removes it from the new repo too", async () => {
    // Made while g/solo used solo and sent there; then the project moves to frontend.
    stopUsing(db, HOST, "g/solo");
    await shareProject("solo", HOST, "g/solo");
    const pid = (db.prepare(`SELECT id FROM projects WHERE path_with_namespace = 'g/solo'`).get() as { id: number }).id;
    const mr = (db.prepare(`SELECT id FROM merge_requests WHERE project_id = ?`).get(pid) as { id: number }).id;
    const c = insertCorrection(db, { mergeRequestId: mr, category: null, originalScore: 50, correctedScore: 60, reason: "mine" });
    await syncSource(db, getSource("solo"));
    stopUsing(db, HOST, "g/solo");
    await shareProject("frontend", HOST, "g/solo");
    await syncSource(db, getSource("frontend"), fakeHost());
    const files = () => run(sourceDir("frontend"), "ls-files", "--", `projects/${HOST}/g/solo/records`).split("\n").filter(Boolean).length;
    const before = files();
    expect(before).toBeGreaterThan(0);
    db.prepare(`DELETE FROM corrections WHERE id = ?`).run(c);
    await syncSource(db, getSource("frontend"), fakeHost());
    expect(files()).toBe(before - 1);
  });

  it("host-wide memory from a repo is only used in that repo's projects", () => {
    const work = upsertProject(db, { host: HOST, id: 1, pathWithNamespace: "g/app", name: "app" }); // frontend's
    const other = upsertProject(db, { host: HOST, id: 9, pathWithNamespace: "g/other", name: "other" }); // no memory repo
    const mr = upsertMergeRequest(db, { projectId: work, mrIid: 7, authorUsername: "alice", sha: "s", title: "t", mergedAt: null, source: "live" }).id;
    const alice = { host: HOST, username: "alice" };
    const team = insertInsight(db, { authorUsername: "alice", host: HOST, projectId: null, category: null, insightText: "TEAM HABIT", evidenceMrIds: [] });
    db.prepare(`UPDATE insights SET origin = 'frontend' WHERE id = ?`).run(team);
    insertInsight(db, { authorUsername: "alice", host: HOST, projectId: null, category: null, insightText: "MY HABIT FROM FRONTEND WORK", evidenceMrIds: [mr] });

    const inWork = buildAuthorHistorySummary(db, alice, work);
    expect(inWork).toContain("TEAM HABIT");
    expect(inWork).toContain("MY HABIT FROM FRONTEND WORK");
    expect(buildAuthorHistorySummary(db, alice, other)).toBe("No local memory yet for this author.");

    // Pulled from 'solo' before the project used frontend: no longer used.
    const stale = insertInsight(db, { authorUsername: "alice", host: HOST, projectId: work, category: null, insightText: "STALE SOLO RULE", evidenceMrIds: [] });
    db.prepare(`UPDATE insights SET origin = 'solo' WHERE id = ?`).run(stale);
    const c = insertCorrection(db, { mergeRequestId: mr, category: null, originalScore: 10, correctedScore: 90, reason: "STALE SOLO REASON" });
    db.prepare(`UPDATE corrections SET origin = 'solo' WHERE id = ?`).run(c);
    expect(buildAuthorHistorySummary(db, alice, work)).not.toMatch(/STALE SOLO/);
  });

  it("syncAll keeps going past a repo that fails", async () => {
    const runs = await syncAll(db, "pull", [{ name: "ghost", url: "x", projects: [], autoSync: true }, getSource("solo")]);
    expect(runs.map((r) => [r.name, !!r.error])).toEqual([["ghost", true], ["solo", false]]);
  });

  it("--host names the real host behind an ssh alias, but can't relabel an https address", async () => {
    await expect(addSource("fake", "https://gitlab.com/x/y.git", undefined, "github.com")).rejects.toThrow(/is on gitlab.com/);
  });

  it("removing a memory repo drops what came from it and its clone, keeps your own rows", () => {
    const pid = upsertProject(db, { host: HOST, id: 42, pathWithNamespace: "g/rm", name: "rm" });
    const mr = upsertMergeRequest(db, { projectId: pid, mrIid: 1, authorUsername: "bob", sha: "s", title: "t", mergedAt: null, source: "live" }).id;
    const theirs = insertCorrection(db, { mergeRequestId: mr, category: null, originalScore: 1, correctedScore: 2, reason: "theirs" });
    db.prepare(`UPDATE corrections SET origin = 'solo', uid = 'u-rm' WHERE id = ?`).run(theirs);
    insertCorrection(db, { mergeRequestId: mr, category: null, originalScore: 1, correctedScore: 3, reason: "mine" });
    removeSource(db, "solo");
    expect((loadConfig().sources ?? []).map((s) => s.name)).not.toContain("solo");
    expect(existsSync(sourceDir("solo"))).toBe(false);
    expect(db.prepare(`SELECT reason FROM corrections WHERE merge_request_id = ?`).all(mr)).toEqual([{ reason: "mine" }]);
  });

  it("never shows a token kept in a repo URL", () => {
    expect(displayUrl("https://oauth2:glpat-xyz@gitlab.com/t/data.git")).toBe("https://gitlab.com/t/data.git");
    expect(displayUrl("git@gitlab.com:t/data.git")).toBe("git@gitlab.com:t/data.git");
  });
});

describe("switching a memory repo to straight to main", () => {
  const db = openDb(":memory:");
  const host = fakeHost();
  /** A maintainer merges the member's review branch into main. */
  const merge = (repo: string) => {
    const m = teammate(repo);
    run(m, "merge", "--quiet", "--no-edit", `origin/${memberBranch(loadConfig().member!.id)}`);
    run(m, "push", "--quiet", "origin", "main");
  };

  it("goes through a merge request, can't be bypassed by a local edit, and applies once merged", async () => {
    const repo = bareRepo("agile");
    await addSource("agile", repo, undefined, HOST);
    await shareProject("agile", HOST, "g/agile");
    review(db, "first", "g/agile", 7);
    expect((await syncSource(db, getSource("agile"), host)).review).toBeDefined(); // review mode by default
    merge(repo);

    // Switching sends the manifest change through the merge request; main still says review.
    setReviewMode(sourceDir("agile"), false);
    review(db, "second", "g/agile", 7);
    const before = run(repo, "rev-parse", "main");
    expect((await syncSource(db, getSource("agile"), host)).review).toBeDefined();
    expect(run(repo, "rev-parse", "main")).toBe(before);

    // Merged: every later sync pushes straight to main.
    merge(repo);
    await syncSource(db, getSource("agile"), host); // picks up main's new mode
    review(db, "third", "g/agile", 7);
    const r = await syncSource(db, getSource("agile"), host);
    expect(r.review).toBeUndefined();
    expect(r.sent).toBe(1);
    expect(run(teammate(repo), "grep", "-l", "third")).toMatch(/records\//);
  });

  it("sending mode is personal: you push straight to main while the team's default stays merge requests", async () => {
    const open = bareRepo("open");
    await addSource("open", open, undefined, HOST);
    await shareProject("open", HOST, "g/open");
    review(db, "first", "g/open", 8);
    expect((await syncSource(db, getSource("open"), host)).review).toBeDefined(); // team default: merge requests
    merge(open);
    setSending("open", "direct");
    review(db, "next", "g/open", 8);
    const r = await syncSource(db, getSource("open"), host);
    expect(r.review).toBeUndefined();
    expect(run(teammate(open), "grep", "-l", "next")).toMatch(/records\//);
    expect(run(open, "show", "main:yolont-source.yaml")).toMatch(/review: true/); // others still default to merge requests
    // An old local commit flipping the manifest, replayed by the rebase, doesn't change the team's default.
    const od = sourceDir("open");
    setReviewMode(od, false);
    run(od, "commit", "--quiet", "-am", "stale commit");
    review(db, "later", "g/open", 8);
    await syncSource(db, getSource("open"), host);
    expect(run(open, "show", "main:yolont-source.yaml")).toMatch(/review: true/);
    // Everything's sent: nothing counts as to send or waiting, though the clone sits on the old review branch.
    expect(run(od, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(memberBranch(loadConfig().member!.id));
    expect([await pendingToSend(db, getSource("open")), await waitingForMerge(getSource("open"))]).toEqual([0, 0]);
    // Back to the team's default: merge requests again.
    setSending("open", null);
    expect(getSource("open").sending).toBeUndefined();
    review(db, "again", "g/open", 8);
    expect((await syncSource(db, getSource("open"), host)).review).toBeDefined();

    // A protected main refuses your direct push, and says how to fix it.
    const locked = bareRepo("locked");
    await addSource("locked", locked, undefined, HOST);
    await shareProject("locked", HOST, "g/locked");
    review(db, "first", "g/locked", 9);
    await syncSource(db, getSource("locked"), host);
    merge(locked);
    writeFileSync(join(locked, "hooks", "update"), '#!/bin/sh\n[ "$1" = refs/heads/main ] && { echo "GitLab: You are not allowed to push code to protected branches on this project." >&2; exit 1; }\nexit 0\n');
    chmodSync(join(locked, "hooks", "update"), 0o755);
    setSending("locked", "direct");
    review(db, "blocked", "g/locked", 9);
    await expect(syncSource(db, getSource("locked"), host)).rejects.toThrow(/Through merge requests/);
  });
});

describe("resetting to main", () => {
  const db = openDb(":memory:");
  const host = fakeHost();
  const insightText = (id: number) => (db.prepare(`SELECT insight_text FROM insights WHERE id = ?`).get(id) as { insight_text: string } | undefined)?.insight_text;
  const mrOf = (projectId: number) => (db.prepare(`SELECT id FROM merge_requests WHERE project_id = ?`).get(projectId) as { id: number }).id;

  it("drops what you never sent, reverts what you changed, restores what you deleted; sends nothing", async () => {
    const repo = bareRepo("scratch");
    await addSource("scratch", repo, undefined, HOST);
    await shareProject("scratch", HOST, "g/scratch");
    setSending("scratch", "direct");
    const mr = mrOf(review(db, "kept", "g/scratch", 11));
    const sent = insertInsight(db, { authorUsername: "alice", host: HOST, projectId: review(db, "kept", "g/scratch", 11), category: null, insightText: "SENT", evidenceMrIds: [mr] });
    const gone = insertCorrection(db, { mergeRequestId: mr, category: null, originalScore: 50, correctedScore: 60, reason: "SENT FIX" });
    await syncSource(db, getSource("scratch"), host);
    const head = run(repo, "rev-parse", "main");

    // Random local changes: a new insight and correction, an edit, a deletion, a shared-file edit.
    const junk = insertInsight(db, { authorUsername: "alice", host: HOST, projectId: null, category: null, insightText: "JUNK", evidenceMrIds: [mr] });
    db.prepare(`INSERT INTO human_review_comments (merge_request_id, author_username, body, created_at, insight_id) VALUES (?, 'bob', 'missed this', '2026-01-01', ?)`).run(mr, junk);
    insertCorrection(db, { mergeRequestId: mr, category: null, originalScore: 50, correctedScore: 99, reason: "TEST" });
    db.prepare(`UPDATE insights SET insight_text = 'EDITED' WHERE id = ?`).run(sent);
    db.prepare(`DELETE FROM corrections WHERE id = ?`).run(gone);
    const conventions = join(sourceProjectDir(sourceDir("scratch"), projectKey(HOST, "g/scratch")), "conventions.md");
    writeFileSync(conventions, "scribble\n");
    expect(await pendingToSend(db, getSource("scratch"))).toBeGreaterThan(0);

    const r = await resetSource(db, getSource("scratch"));
    expect(r).toMatchObject({ discarded: 2, reverted: 1, restored: 1 });
    expect(insightText(junk)).toBeUndefined();
    expect(db.prepare(`SELECT insight_id FROM human_review_comments WHERE body = 'missed this'`).get()).toEqual({ insight_id: null });
    expect(insightText(sent)).toBe("SENT");
    expect((db.prepare(`SELECT reason FROM corrections ORDER BY id`).all() as { reason: string }[]).map((c) => c.reason)).toEqual(["SENT FIX"]);
    expect(existsSync(conventions)).toBe(false); // a new shared file main never had
    expect(await pendingToSend(db, getSource("scratch"))).toBe(0);
    expect(run(repo, "rev-parse", "main")).toBe(head); // nothing was pushed

    // Deleting after a reset still goes out as a deletion.
    db.prepare(`DELETE FROM insights WHERE insight_text = 'SENT'`).run();
    await syncSource(db, getSource("scratch"), host);
    const mate = teammate(repo);
    expect(run(mate, "grep", "-l", "SENT FIX")).toMatch(/records\//); // the restored correction
    expect(() => run(mate, "grep", "-l", '"text": "SENT"')).toThrow(); // the insight's file is gone
  });

  it("in review mode, also empties your waiting merge request branch", async () => {
    setSending("scratch", "review");
    insertInsight(db, { authorUsername: "alice", host: HOST, projectId: null, category: null, insightText: "WAITING", evidenceMrIds: [mrOf(review(db, "kept", "g/scratch", 11))] });
    expect((await syncSource(db, getSource("scratch"), host)).review?.waiting).toBe(2); // the insight and the re-review
    const r = await resetSource(db, getSource("scratch"));
    expect(r).toMatchObject({ discarded: 1, reverted: 1 });
    expect(r.branchReset).toBe(memberBranch(loadConfig().member!.id));
    expect(await waitingForMerge(getSource("scratch"))).toBe(0);
    expect(await pendingToSend(db, getSource("scratch"))).toBe(0);
  });
});
