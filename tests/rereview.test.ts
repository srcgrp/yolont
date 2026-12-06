import { describe, expect, it } from "vitest";
import { renderComment } from "../src/comment/render.js";
import { buildState, carriedOutcome, classifyOrigin, planReview, readState, similar, tagRound, withState, type ReviewState } from "../src/rereview.js";
import { RubricSchema } from "../src/rubric/schema.js";
import { scoreFromFindings } from "../src/scoring/engine.js";
import type { Finding, ScoredCategory } from "../src/scoring/types.js";

const cfg = (over: Record<string, unknown> = {}) =>
  RubricSchema.parse({ version: 1, categories: [{ name: "conventions", weight: 100, type: "llm" }], rereview: over }).rereview;

const state = (over: Partial<ReviewState> = {}): ReviewState => ({ v: 1, round: 1, sha: "a1", findings: [], summaries: {}, ...over });

// a.ts: line 1 context, line 2 added, line 3 context
const DIFF = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,3 @@
 const keep = 1;
+const added = 2;
 const old = 3;
`;

describe("re-review state", () => {
  it("round-trips through the comment, even when an issue contains '-->'", () => {
    const s = state({ findings: [{ category: "c", severity: "major", issue: "closes --> the comment", origin: "introduced", firstRound: 1 }] });
    expect(readState(withState("## body", s))).toEqual(s);
  });

  it("drops findings, then the whole state, to keep the comment under GitHub's limit", () => {
    const f = { category: "c", severity: "minor" as const, issue: "x".repeat(300), origin: "introduced" as const, firstRound: 1 };
    const s = state({ findings: Array.from({ length: 30 }, () => f) });
    const out = withState("b".repeat(50_000), s);
    expect(out.length).toBeLessThanOrEqual(60_000);
    const kept = readState(out)!;
    expect(kept.findings.length).toBeGreaterThan(0);
    expect(kept.findings.length).toBeLessThan(30);
    expect(withState("b".repeat(59_990), s)).toBe("b".repeat(59_990));
  });

  it("treats a missing, garbled or wrong-shape block as no state", () => {
    expect(readState(null)).toBeNull();
    expect(readState("no state here")).toBeNull();
    expect(readState("<!-- yolont-state:v1 !!!notbase64 -->")).toBeNull();
    expect(readState(`<!-- yolont-state:v1 ${Buffer.from(JSON.stringify({ round: "x" })).toString("base64")} -->`)).toBeNull();
  });

  it("is on by default with no round cap", () => {
    expect(cfg()).toEqual({ enabled: true, max_rounds: 0, preexisting_penalty_factor: 0, label: "yolont-rereview" });
  });
});

describe("planReview", () => {
  const p = (prior: ReviewState | null, o: { max?: number; sha?: string; labels?: string[]; force?: boolean } = {}) =>
    planReview({ cfg: cfg({ max_rounds: o.max ?? 3 }), prior, headSha: o.sha ?? "b2", labels: o.labels ?? [], force: o.force ?? false });

  it("first review is a full round 1", () => expect(p(null)).toEqual({ mode: "full", round: 1, usedLabel: false }));
  it("a new commit is the next round", () => expect(p(state({ round: 2 }))).toEqual({ mode: "full", round: 3, usedLabel: false }));
  it("the same commit carries without an LLM call", () => expect(p(state(), { sha: "a1" })).toEqual({ mode: "carry", round: 1, reason: "same-commit" }));
  it("stops at the cap", () => expect(p(state({ round: 3 }))).toEqual({ mode: "carry", round: 3, reason: "cap" }));
  it("no cap when max_rounds is 0", () => expect(p(state({ round: 9 }), { max: 0 }).mode).toBe("full"));
  it("the label buys one more round", () => expect(p(state({ round: 3 }), { labels: ["yolont-rereview"] })).toEqual({ mode: "full", round: 4, usedLabel: true }));
  it("the env override forces a review, same commit or not", () => {
    expect(p(state({ round: 3 }), { force: true }).mode).toBe("full");
    expect(p(state(), { sha: "a1", force: true }).mode).toBe("full");
  });
});

describe("origin and matching", () => {
  it("tags context lines pre-existing, added or unresolvable lines introduced", () => {
    expect(classifyOrigin({ severity: "minor", file: "a.ts", line: 3, issue: "x" }, DIFF)).toBe("pre-existing");
    expect(classifyOrigin({ severity: "minor", file: "a.ts", line: 2, issue: "x" }, DIFF)).toBe("introduced");
    expect(classifyOrigin({ severity: "minor", file: "a.ts", line: 99, issue: "x" }, DIFF)).toBe("introduced");
    expect(classifyOrigin({ severity: "minor", issue: "x" }, DIFF)).toBe("introduced");
  });

  it("matches reworded issues but not different ones", () => {
    expect(similar("Missing error handling in `fetchUser` call", "fetchUser call is missing error handling")).toBe(true);
    expect(similar("Missing error handling in fetchUser", "Variable name does not follow camelCase")).toBe(false);
  });

  it("tags new, still open and fixed against the previous round, ignoring line drift", () => {
    const prior = state({
      findings: [
        { category: "conventions", severity: "major", file: "a.ts", line: 1, issue: "Missing error handling in fetchUser", origin: "introduced", firstRound: 1 },
        { category: "conventions", severity: "minor", file: "a.ts", line: 5, issue: "Unused import of lodash", origin: "introduced", firstRound: 1 },
      ],
    });
    const findings: Finding[] = [
      { severity: "major", file: "a.ts", line: 2, issue: "fetchUser has missing error handling" },
      { severity: "minor", file: "a.ts", line: 3, issue: "Magic number should be a named constant" },
    ];
    const cats = new Map([["conventions", { findings, summary: "s" }]]);
    expect(tagRound(cats, prior, 2, DIFF)).toEqual({ fixed: 1 });
    expect(findings.map((f) => [f.firstRound, f.origin])).toEqual([
      [1, "introduced"],
      [2, "pre-existing"],
    ]);

    const next = buildState(2, "b2", cats);
    expect(next).toMatchObject({ round: 2, sha: "b2", summaries: { conventions: "s" } });
    expect(next.findings.map((f) => f.firstRound)).toEqual([1, 2]);
  });

  it("carries the last round's findings per category", () => {
    const prior = state({ findings: [{ category: "conventions", severity: "major", issue: "x", origin: "introduced", firstRound: 1 }], summaries: { conventions: "ok" } });
    const out = carriedOutcome(prior, ["conventions", "security"], "carried");
    if (out.status !== "ok") throw new Error("expected ok");
    expect(out.categories.get("conventions")).toEqual({ findings: [{ severity: "major", issue: "x", origin: "introduced", firstRound: 1 }], summary: "ok (carried)" });
    expect(out.categories.get("security")?.findings).toEqual([]);
  });
});

describe("scoring and rendering", () => {
  const penalties = { minor: 3, major: 8, critical: 20 };
  const pre: Finding = { severity: "major", issue: "old", origin: "pre-existing" };

  it("scales pre-existing penalties, default unchanged", () => {
    expect(scoreFromFindings([pre], penalties)).toBe(92);
    expect(scoreFromFindings([pre], penalties, 1, 0)).toBe(100);
    expect(scoreFromFindings([pre], penalties, 1, 0.5)).toBe(96);
  });

  const render = (findings: Finding[], rereview: Parameters<typeof renderComment>[0]["rereview"]) => {
    const categories: ScoredCategory[] = [{ name: "conventions", weight: 100, effectiveWeight: 100, available: true, score: 90, findings }];
    return renderComment({
      finalScore: 90,
      pass: true,
      gate: false,
      threshold: 80,
      truncatedDiff: false,
      categories,
      projectWebUrl: "https://github.com/o/r",
      forge: "github",
      sha: "b2",
      trend: { recentScores: [], weakestCategory: null },
      record: { projectId: "o/r", mrIid: 1, sha: "b2", scoredAt: "", finalScore: 90, categoryScores: {}, topFindings: [] },
      rereview,
    });
  };
  const base = { round: 2, maxRounds: 3, label: "yolont-rereview", fixed: 1, preexistingFactor: 0 };

  it("shows round counts, still-open tags and a separate pre-existing list", () => {
    const body = render([{ severity: "major", issue: "kept", firstRound: 1, origin: "introduced" }, { severity: "minor", issue: "fresh", firstRound: 2, origin: "introduced" }, { ...pre, firstRound: 2 }], base);
    expect(body).toContain("**Round 2 of 3** · 1 new · 1 still open · 1 fixed · 1 pre-existing");
    expect(body).toContain("kept _(still open since round 1)_");
    expect(body).toContain("Pre-existing code (1, not penalized)");
    expect(body.split("### Top findings")[1]!.split("<details>")[0]).not.toContain("old");
  });

  it("shows the cap banner", () => {
    const body = render([{ severity: "major", issue: "kept", firstRound: 1 }], { ...base, round: 3, carried: "cap" });
    expect(body).toContain("Round cap reached (3/3)");
    expect(body).toContain("`yolont-rereview` label");
  });

  it("adds nothing when re-review is off", () => {
    const body = render([{ severity: "major", issue: "kept" }], undefined);
    expect(body).not.toMatch(/Round|Pre-existing|still open/);
  });
});

describe("quick rounds (risk tiers, steer)", () => {
  const prior = state({
    findings: [
      { category: "maintainability", severity: "major", file: "a.ts", issue: "god function", origin: "introduced", firstRound: 1 },
      { category: "conventions", severity: "minor", file: "a.ts", issue: "bad name", origin: "introduced", firstRound: 1 },
    ],
    summaries: { maintainability: "one big function", conventions: "naming" },
  });
  const skipped = new Set(["maintainability"]);

  it("doesn't count an unreviewed category's findings as fixed, and keeps them in the state", () => {
    const cats = new Map([["conventions", { findings: [] as Finding[], summary: "clean now" }]]);
    expect(tagRound(cats, prior, 2, DIFF, skipped).fixed).toBe(1); // only the conventions one
    const next = buildState(2, "b2", cats, { prior, skipped });
    expect(next.findings.map((f) => f.issue)).toEqual(["god function"]);
    expect(next.summaries).toEqual({ maintainability: "one big function", conventions: "clean now" });
    expect(next.skipped).toEqual(["maintainability"]);
  });

  it("a carried quick round stays unscored for what it skipped", () => {
    const outcome = carriedOutcome(buildState(2, "b2", new Map([["conventions", { findings: [] as Finding[], summary: "" }]]), { prior, skipped }), ["conventions", "maintainability"], "same commit");
    expect(outcome.status === "ok" && [...(outcome.notRequested ?? [])]).toEqual(["maintainability"]);
    expect(outcome.status === "ok" && [...outcome.categories.keys()]).toEqual(["conventions"]);
  });

  it("a full round after a quick one still has no skipped list", () => {
    expect(buildState(3, "c3", new Map()).skipped).toBeUndefined();
  });
});
