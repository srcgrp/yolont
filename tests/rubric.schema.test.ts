import { describe, expect, it } from "vitest";
import { DEFAULT_VOLUME_SCALING, RubricSchema } from "../src/rubric/schema.js";

const validRubric = {
  version: 1,
  categories: [
    { name: "tests", weight: 25, type: "hybrid", source: "test_report" },
    { name: "lint_and_types", weight: 15, type: "deterministic", source: "job:lint" },
    { name: "conventions", weight: 20, type: "llm" },
    { name: "maintainability", weight: 15, type: "llm" },
    { name: "security", weight: 15, type: "llm" },
    { name: "pr_hygiene", weight: 10, type: "deterministic", source: "diff_size" },
  ],
};

describe("RubricSchema", () => {
  it("accepts a valid rubric and fills in defaults", () => {
    const result = RubricSchema.parse(validRubric);
    expect(result.threshold).toBe(80);
    expect(result.gate).toBe(false);
    expect(result.categories).toHaveLength(6);
    expect(result.volume_scaling).toEqual(DEFAULT_VOLUME_SCALING);
  });

  it("rejects weights that don't sum to 100", () => {
    const bad = { ...validRubric, categories: [validRubric.categories[0]] };
    const result = RubricSchema.safeParse(bad);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toMatch(/Rubric weights must sum to 100, got 25/);
    }
  });

  it("rejects a deterministic/hybrid category with no source", () => {
    const bad = {
      ...validRubric,
      categories: [
        { name: "tests", weight: 100, type: "deterministic" },
      ],
    };
    const result = RubricSchema.safeParse(bad);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.message.includes("requires a 'source'"))).toBe(true);
    }
  });

  it("rejects source: 'secrets' — it's an unconditional pre-check, not a wireable source", () => {
    const bad = {
      ...validRubric,
      categories: [
        { name: "tests", weight: 50, type: "llm" },
        { name: "security", weight: 50, type: "hybrid", source: "secrets" },
      ],
    };
    const result = RubricSchema.safeParse(bad);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.message.includes("source 'secrets' is not supported"))).toBe(true);
    }
  });

  it("rejects duplicate category names", () => {
    const bad = {
      ...validRubric,
      categories: [
        { name: "tests", weight: 50, type: "llm" },
        { name: "tests", weight: 50, type: "llm" },
      ],
    };
    const result = RubricSchema.safeParse(bad);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.message.includes("Duplicate category name"))).toBe(true);
    }
  });
});
