import { describe, expect, it } from "vitest";
import { computeFinalScore, scoreFromFindings } from "../src/scoring/engine.js";
import type { CategoryResult, Finding } from "../src/scoring/types.js";

const penalties = { minor: 3, major: 8, critical: 20 };

describe("scoreFromFindings", () => {
  it("returns 100 with no findings", () => {
    expect(scoreFromFindings([], penalties)).toBe(100);
  });

  it("subtracts per-severity penalties", () => {
    const findings: Finding[] = [
      { severity: "minor", issue: "a" },
      { severity: "major", issue: "b" },
    ];
    expect(scoreFromFindings(findings, penalties)).toBe(100 - 3 - 8);
  });

  it("clamps at 0 for many critical findings", () => {
    const findings: Finding[] = Array.from({ length: 10 }, () => ({ severity: "critical" as const, issue: "x" }));
    expect(scoreFromFindings(findings, penalties)).toBe(0);
  });
});

describe("computeFinalScore", () => {
  const baseCategories: CategoryResult[] = [
    { name: "tests", weight: 25, available: true, score: 100, findings: [] },
    { name: "lint_and_types", weight: 15, available: true, score: 80, findings: [] },
    { name: "conventions", weight: 20, available: true, score: 70, findings: [] },
    { name: "maintainability", weight: 15, available: true, score: 90, findings: [] },
    { name: "security", weight: 15, available: true, score: 100, findings: [] },
    { name: "pr_hygiene", weight: 10, available: true, score: 100, findings: [] },
  ];

  it("computes the weighted sum from the PRD example category scores (final=90, pass at threshold 80)", () => {
    // 100*.25 + 80*.15 + 70*.20 + 90*.15 + 100*.15 + 100*.10 = 89.5 -> rounds to 90
    const result = computeFinalScore(baseCategories, 80);
    expect(result.finalScore).toBe(90);
    expect(result.pass).toBe(true);
  });

  it("fails when below threshold", () => {
    const result = computeFinalScore(baseCategories, 95);
    expect(result.pass).toBe(false);
  });

  it("redistributes weight away from unavailable categories instead of dropping it", () => {
    const categories: CategoryResult[] = [
      { name: "tests", weight: 50, available: true, score: 100, findings: [] },
      { name: "conventions", weight: 50, available: false, score: 50, findings: [], note: "no data" },
    ];
    const result = computeFinalScore(categories, 80);
    // "tests" absorbs all the weight since it's the only available category.
    expect(result.categories.find((c) => c.name === "tests")?.effectiveWeight).toBe(100);
    expect(result.categories.find((c) => c.name === "conventions")?.effectiveWeight).toBe(0);
    expect(result.finalScore).toBe(100);
  });

  it("falls back to a neutral 50 when nothing is available", () => {
    const categories: CategoryResult[] = [
      { name: "tests", weight: 100, available: false, score: 50, findings: [], note: "no data" },
    ];
    const result = computeFinalScore(categories, 80);
    expect(result.finalScore).toBe(50);
    expect(result.pass).toBe(false);
  });
});
