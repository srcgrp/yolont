import { describe, expect, it } from "vitest";
import { DEFAULT_VOLUME_SCALING } from "../src/rubric/schema.js";
import { computeFinalScore, scoreFromFindings, volumeFactor } from "../src/scoring/engine.js";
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

describe("volumeFactor", () => {
  const major: Finding[] = [{ severity: "major", issue: "m" }];
  const twoCritical: Finding[] = [
    { severity: "critical", issue: "c1" },
    { severity: "critical", issue: "c2" },
  ];
  const score = (findings: Finding[], lines: number, files: number) =>
    scoreFromFindings(findings, penalties, volumeFactor({ added: lines, deleted: 0, files }, DEFAULT_VOLUME_SCALING));

  it("one major in a 1-file change costs more than two criticals across 30 files", () => {
    for (const smallLines of [10, 30]) {
      for (const linesPerFile of [5, 20, 50]) {
        expect(score(major, smallLines, 1)).toBeLessThan(score(twoCritical, 30 * linesPerFile, 30));
      }
    }
  });

  it("is 1 at the reference size and clamps at both ends", () => {
    const cfg = { ...DEFAULT_VOLUME_SCALING, lines_per_file: 0 };
    expect(volumeFactor({ added: 200, deleted: 0, files: 1 }, cfg)).toBe(1);
    expect(volumeFactor({ added: 1, deleted: 0, files: 1 }, cfg)).toBe(cfg.max_factor);
    expect(volumeFactor({ added: 100_000, deleted: 0, files: 1 }, cfg)).toBe(cfg.min_factor);
  });

  it("exponent 0 disables size scaling", () => {
    expect(volumeFactor({ added: 5000, deleted: 0, files: 40 }, { ...DEFAULT_VOLUME_SCALING, exponent: 0 })).toBe(1);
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

  it("computes the weighted sum from a worked example's category scores (final=90, pass at threshold 80)", () => {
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
