import { describe, expect, it } from "vitest";
import { loadRubric } from "../src/rubric/loader.js";

describe("shipped default rubric", () => {
  it(".pr-reviewer/rubric.yml parses and its weights sum to 100", () => {
    const rubric = loadRubric(".pr-reviewer/rubric.yml");
    expect(rubric.categories.reduce((sum, c) => sum + c.weight, 0)).toBe(100);
    expect(rubric.gate).toBe(false);
  });
});
