import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RubricSchema } from "../src/rubric/schema.js";
import { computeFinalScore } from "../src/scoring/engine.js";
import { resolveCategory, type LlmOutcome } from "../src/scoring/resolve.js";
import { assessRisk, classifyRisk, narrowForDepth, DEFAULT_ALWAYS_HIGH, parsePolicy, PolicyError, renderPolicyYaml, renderRisk, writeRiskOutputs, type RiskInput } from "../src/risk.js";
import type { ZoneHit } from "../src/zones/zones.js";

const policy = parsePolicy("version: 1\ntrusted_authors: [Alice]\nautomation_authors: ['dependabot[bot]']\nalways_high: ['**/migrations/**']\n");
const zone = (level: "red" | "amber" | "green", files = ["src/pay/a.ts"]): ZoneHit => ({ zone: { id: `z-${level}`, level, paths: ["x"], why: "", watch_for: [] }, files });
const run = (over: Partial<RiskInput>) => classifyRisk({ files: ["README.md"], lines: 10, maxLines: 500, zoneHits: [], author: "alice", policy, ...over });

describe("classifyRisk", () => {
  it("is low for a trusted author's small change with no risk signals", () => {
    expect(run({})).toMatchObject({ tier: "low", depth: "quick", requiredApprovals: 0, reasons: [] });
  });

  it.each<[string, Partial<RiskInput>, string, RegExp | null]>([
    ["red zone", { zoneHits: [zone("red")] }, "high", /red zone 'z-red'/],
    ["amber zone", { zoneHits: [zone("amber")] }, "medium", /amber zone/],
    ["green zone", { zoneHits: [zone("green")] }, "low", null],
    ["always-high path", { files: ["db/migrations/001.sql"] }, "high", /always-high path/],
    ["own config", { files: [".yolont/policy.yml"] }, "high", /Yolont's own config/],
    ["legacy own config", { files: [".ethos/zones.yaml"] }, "high", /Yolont's own config/],
    ["CI file", { files: [".github/workflows/ci.yml"] }, "medium", /CI \/ build/],
    ["over max_lines", { lines: 600 }, "medium", /600 lines > 500/],
    ["over 2× max_lines", { lines: 1200 }, "high", /2 × 500/],
    ["amber + big", { zoneHits: [zone("amber")], lines: 600 }, "high", /600 lines/],
    ["untrusted author", { author: "mallory" }, "medium", /mallory not in trusted_authors/],
    ["unknown author", { author: "" }, "medium", /unknown not in trusted_authors/],
    ["bot", { author: "dependabot[bot]" }, "medium", /automation author/],
  ])("%s", (_, over, tier, reason) => {
    const r = run(over);
    expect(r.tier).toBe(tier);
    if (reason) expect(r.reasons.join("\n")).toMatch(reason);
  });

  it("trust never lowers a tier, and a prediction (no author) skips the trust check", () => {
    expect(run({ zoneHits: [zone("red")], author: "alice" }).tier).toBe("high");
    expect(run({ author: undefined }).tier).toBe("low");
  });

  it("a PR can't lower its own tier by editing the policy: own-config edits are always high", () => {
    const lax = parsePolicy("version: 1\ntrusted_authors: [mallory]\n");
    expect(classifyRisk({ files: [".yolont/policy.yml", "src/a.ts"], lines: 3, maxLines: 500, zoneHits: [], author: "mallory", policy: lax }).tier).toBe("high");
  });

  it("maps tiers to the policy's approvals and depth", () => {
    const p = parsePolicy("approvals: { high: 3 }\ndepth_by_tier: { high: standard }\n");
    expect(classifyRisk({ files: [".gitlab-ci.yml", "a/migrations/x"], lines: 1, maxLines: 500, zoneHits: [zone("red")], policy: p })).toMatchObject({ tier: "high", requiredApprovals: 3, depth: "standard" });
  });
});

describe("assessRisk", () => {
  const base = { files: [] as string[], lines: 1, maxLines: 500, zoneHits: [], author: "alice" };
  it("is off without a policy", () => {
    expect(assessRisk(null, "diff --git a/src/a.ts b/src/a.ts\n", { ...base, files: ["src/a.ts"] })).toBeNull();
  });
  it("still tiers a PR that deletes or renames away the policy file", () => {
    expect(assessRisk(null, "diff --git a/.yolont/policy.yml b/.yolont/policy.yml\ndeleted file mode 100644\n", { ...base, files: [".yolont/policy.yml"] })?.tier).toBe("high");
    expect(assessRisk(null, "diff --git a/.yolont/policy.yml b/docs/p.yml\n", { ...base, files: ["docs/p.yml"] })?.tier).toBe("high");
  });
  it("a PR that edits the policy gets the default policy, not its own", () => {
    const evil = parsePolicy("mode: steer\napprovals: { high: 0 }\ndepth_by_tier: { high: quick }\nquick: { categories: [] }\ntrusted_authors: [alice]\n");
    const risk = assessRisk(evil, "diff --git a/.yolont/policy.yml b/.yolont/policy.yml\n", { ...base, files: [".yolont/policy.yml"] })!;
    expect(risk).toMatchObject({ tier: "high", requiredApprovals: 2, mode: "report", depth: "deep" });
    expect(narrowForDepth(evil, risk, [{ name: "security" }, { name: "conventions" }]).categories).toHaveLength(2);
  });
  it("classifies a rename's old path too", () => {
    expect(assessRisk(policy, "diff --git a/db/migrations/1.sql b/old/1.sql\n", { ...base, files: ["old/1.sql"] })?.reasons.join()).toMatch(/always-high/);
  });
});

describe("policy file", () => {
  it("defaults an empty file and rejects bad values", () => {
    expect(parsePolicy("")).toMatchObject({ approvals: { low: 0, medium: 1, high: 2 }, trusted_authors: [], automation_tier: "medium" });
    expect(() => parsePolicy("approvals: { high: 9 }")).toThrow(PolicyError);
    expect(() => parsePolicy("version: 2")).toThrow(PolicyError);
    expect(() => parsePolicy("a: [")).toThrow(/not valid YAML/);
  });

  it("the wizard's YAML reads back as written", () => {
    const back = parsePolicy(renderPolicyYaml({ mode: "steer", quick: { categories: ["security", "conventions"] }, trusted_authors: ["alice", "o'neil"], always_high: DEFAULT_ALWAYS_HIGH, approvals: { low: 0, medium: 2, high: 3 } }));
    expect(back).toMatchObject({ mode: "steer", quick: { categories: ["security", "conventions"] }, trusted_authors: ["alice", "o'neil"], always_high: DEFAULT_ALWAYS_HIGH, approvals: { low: 0, medium: 2, high: 3 } });
    expect(parsePolicy(renderPolicyYaml({ mode: "report", quick: { categories: [] }, trusted_authors: [], always_high: [], approvals: { low: 0, medium: 1, high: 2 } }))).toMatchObject({ mode: "report", quick: { categories: [] }, trusted_authors: [] });
  });
});

describe("outputs and comment", () => {
  it("appends GitHub outputs and writes a GitLab dotenv", () => {
    const dir = mkdtempSync(join(tmpdir(), "yolont-risk-"));
    const env = { GITHUB_OUTPUT: join(dir, "out"), YOLONT_OUTPUT_FILE: join(dir, "risk.env") };
    writeRiskOutputs({ tier: "high", mode: "report", depth: "deep", requiredApprovals: 2, reasons: [] }, env);
    expect(readFileSync(env.GITHUB_OUTPUT, "utf8")).toBe("risk-tier=high\nreview-depth=deep\nrequired-approvals=2\n");
    expect(readFileSync(env.YOLONT_OUTPUT_FILE, "utf8")).toContain("YOLONT_RISK_TIER=high\n");
  });

  it("renders the tier, the approvals and escaped reasons", () => {
    const text = renderRisk({ tier: "high", mode: "report", depth: "deep", requiredApprovals: 2, reasons: ["red zone 'pay' (<script>.ts)"] }).join("\n");
    expect(text).toContain("🔴 HIGH · recommend 2 human approvals");
    expect(text).toContain("&lt;script&gt;");
    expect(renderRisk({ tier: "low", mode: "report", depth: "quick", requiredApprovals: 0, reasons: [] }).join("\n")).toContain("no human approval needed");
  });
});

describe("steer: quick depth", () => {
  const cats = [{ name: "security" }, { name: "conventions" }, { name: "maintainability" }];
  const steer = parsePolicy("mode: steer\nquick: { categories: [security] }\n");
  const low = classifyRisk({ files: ["README.md"], lines: 1, maxLines: 500, zoneHits: [], policy: steer });

  it("narrows only for steer + quick", () => {
    expect(narrowForDepth(null, low, cats).categories).toHaveLength(3);
    expect(narrowForDepth(parsePolicy("quick: { categories: [security] }"), { ...low, mode: "report" }, cats).notRequested).toBeUndefined();
    expect(narrowForDepth(steer, { ...low, depth: "standard" }, cats).categories).toHaveLength(3);
    const risk = { ...low };
    const r = narrowForDepth(steer, risk, cats);
    expect(r.categories.map((c) => c.name)).toEqual(["security"]);
    expect([...r.notRequested!]).toEqual(["conventions", "maintainability"]);
    expect(risk.skipped).toEqual(["conventions", "maintainability"]);
    expect(renderRisk(risk).join("\n")).toContain("depth **quick** (not reviewed: conventions, maintainability)");
  });

  it("[] means no LLM categories; an unknown name throws instead of shrinking the review", () => {
    expect(narrowForDepth(parsePolicy("mode: steer\nquick: { categories: [] }"), low, cats).categories).toEqual([]);
    expect(() => narrowForDepth(parsePolicy("mode: steer\nquick: { categories: [securty] }"), low, cats)).toThrow(/securty/);
  });

  it("a category left out is unscored, not 0: the weights renormalise", () => {
    const rubric = RubricSchema.parse({ version: 1, categories: [{ name: "security", weight: 50, type: "llm" }, { name: "maintainability", weight: 50, type: "llm" }] });
    const outcome: LlmOutcome = { status: "ok", categories: new Map([["security", { findings: [], summary: "ok" }]]), notRequested: new Set(["maintainability"]) };
    const results = rubric.categories.map((c) => resolveCategory(c, new Map(), outcome, rubric.severity_penalties));
    expect(results[1]).toMatchObject({ available: false, note: expect.stringContaining("not reviewed at this depth") });
    expect(computeFinalScore(results, 70).finalScore).toBe(100);
  });
});
