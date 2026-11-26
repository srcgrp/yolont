import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderComment } from "../src/comment/render.js";
import { truncateDiff } from "../src/git.js";
import { buildReviewJsonSchema, buildReviewPrompt } from "../src/llm/provider.js";
import { LlmReviewResponseSchema } from "../src/llm/schema.js";
import { globToRegExp, keepKnownVerdicts, loadZones, matchZones, renderZonesMermaid, type Zone } from "../src/zones/zones.js";

const zones: Zone[] = [
  { id: "lazy-pages", level: "green", paths: ["src/pages/**"], why: "lazy", watch_for: [] },
  { id: "root-providers", level: "red", paths: ["src/providers/**", "src/App.tsx"], why: "every render", watch_for: ["fetch at mount"] },
  { id: "hooks", level: "amber", paths: ["src/**/use*.ts"], why: "shared", watch_for: [] },
];

describe("globToRegExp", () => {
  it.each([
    ["src/providers/**", "src/providers/Theme.tsx", true],
    ["src/providers/**", "src/providers/deep/Auth.tsx", true],
    ["src/providers/**", "src/providersX/Theme.tsx", false],
    ["*.tsx", "App.tsx", true],
    ["*.tsx", "src/App.tsx", false],
    ["**/*.test.ts", "a/b/x.test.ts", true],
    ["**/*.test.ts", "x.test.ts", true],
    ["src/App.tsx", "src/App.tsx", true],
    ["src/App.tsx", "src/AppXtsx", false],
  ])("%s vs %s → %s", (glob, path, expected) => {
    expect(globToRegExp(glob).test(path)).toBe(expected);
  });
});

describe("matchZones", () => {
  it("records every zone a file falls into, most severe first, skipping untouched zones", () => {
    const hits = matchZones(zones, ["src/App.tsx", "src/providers/useAuth.ts", "README.md"]);
    expect(hits.map((h) => [h.zone.id, h.files])).toEqual([
      ["root-providers", ["src/App.tsx", "src/providers/useAuth.ts"]],
      ["hooks", ["src/providers/useAuth.ts"]],
    ]);
  });
});

describe("zones in the review pipeline", () => {
  it("lists changed files past the truncation cut", () => {
    const block = (f: string) => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n-a\n+b\n`;
    const result = truncateDiff(block("src/a.ts") + block("src/App.tsx"), 20);
    expect(result.truncated).toBe(true);
    expect(result.files).toEqual(["src/a.ts", "src/App.tsx"]);
  });

  it("adds the zone prompt section and schema field only when zones matched", () => {
    const base = { diff: "", truncated: false, conventions: "", categories: [], authorHistorySummary: "" };
    expect(buildReviewPrompt(base)).not.toContain("Performance zones");
    expect(buildReviewJsonSchema(["x"])).not.toHaveProperty("properties.zone_verdicts");

    const hits = matchZones(zones, ["src/App.tsx"]);
    expect(buildReviewPrompt({ ...base, zones: hits })).toContain("- root-providers (red): every render");
    expect(buildReviewJsonSchema(["x"], ["root-providers"])).toHaveProperty("properties.zone_verdicts.items.properties.zone_id.enum", [
      "root-providers",
    ]);
  });

  it("never fails the review over a malformed zone_verdicts block, and drops unknown zone ids", () => {
    const parsed = LlmReviewResponseSchema.parse({ categories: [], zone_verdicts: [{ zone_id: "x", impact: "huge" }] });
    expect(parsed.zone_verdicts).toBeUndefined();

    const hits = matchZones(zones, ["src/App.tsx"]);
    const kept = keepKnownVerdicts(
      [
        { zone_id: "root-providers", impact: "high", verdict: "adds fetch at mount" },
        { zone_id: "made-up", impact: "low", verdict: "?" },
      ],
      hits,
    );
    expect(kept.map((v) => v.zone_id)).toEqual(["root-providers"]);
  });

  it("renders touched zones bold and untouched faded in the Mermaid map", () => {
    const out = renderZonesMermaid(zones, matchZones(zones, ["src/App.tsx"]));
    expect(out).toContain(`z_root_providers["root-providers · 1 file(s)"]:::red`);
    expect(out).toContain(`z_lazy_pages["lazy-pages"]:::greenFaded`);
  });
});

describe("renderComment zones section", () => {
  it("adds the map and per-zone verdict line with escaped file paths", () => {
    const hits = matchZones(zones, ["src/App.tsx"]);
    const out = renderComment({
      finalScore: 80,
      pass: true,
      gate: false,
      threshold: 70,
      truncatedDiff: false,
      categories: [],
      projectWebUrl: "https://gitlab.example/p",
      sha: "abc",
      trend: { recentScores: [], weakestCategory: null },
      record: { projectId: 1, mrIid: 1, sha: "abc", scoredAt: "", finalScore: 80, categoryScores: {}, topFindings: [] },
      zones: { zones, hits, verdicts: [{ zone_id: "root-providers", impact: "high", verdict: "adds <fetch> at mount" }] },
    });
    expect(out).toContain("### Performance zones");
    expect(out).toContain("```mermaid");
    expect(out).toContain("- 🔴 **root-providers** (red) — impact **high**: adds &lt;fetch&gt; at mount");
    expect(out).toContain("<sub>`src/App.tsx`</sub>");
  });
});

describe("loadZones", () => {
  it("treats a missing file as zones-off and parses a zones file", () => {
    expect(loadZones("does/not/exist.yaml")).toBeNull();
    const path = join(mkdtempSync(join(tmpdir(), "ethos-zones-")), "zones.yaml");
    writeFileSync(path, 'zones:\n  - id: root-providers\n    level: red\n    paths: ["src/providers/**"]\n    why: "every render"\n');
    expect(loadZones(path)?.find((z) => z.id === "root-providers")?.level).toBe("red");
  });
});

describe("reviewer focus", () => {
  it("puts focus guidance before the diff and asks for focus_notes only when focused", () => {
    const base = { diff: "DIFF", truncated: false, conventions: "", categories: [{ name: "x", description: "" }], authorHistorySummary: "" };
    const prompt = buildReviewPrompt({ ...base, reviewerFocus: "wrong function calls" });
    expect(prompt.indexOf("wrong function calls")).toBeLessThan(prompt.indexOf("Team conventions"));
    expect(prompt).toContain("focus_notes");
    expect(buildReviewPrompt(base)).not.toContain("focus");
    expect(buildReviewJsonSchema(["x"], [], true)).toHaveProperty("properties.focus_notes");
    expect(buildReviewJsonSchema(["x"])).not.toHaveProperty("properties.focus_notes");
    expect(LlmReviewResponseSchema.parse({ categories: [], focus_notes: 5 }).focus_notes).toBeUndefined();
  });
});
