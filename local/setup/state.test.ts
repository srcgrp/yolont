import { describe, expect, it } from "vitest";
import { loadRubric } from "../../src/rubric/loader.js";
import { saveConfig } from "../config/config.js";
import { setSecret } from "../config/secrets.js";
import { resolveProjectFiles } from "../conventions/resolve.js";
import { saveConventions } from "../conventions/generate.js";
import { skipZones } from "../zones/generate.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userProjectDir } from "../paths.js";
import { projectKey, sourceProjectDir } from "../sync/records.js";
import { sourceDir } from "../sync/source.js";
import { currentWeights, missingSteps, normalizeWeights, presetFits, saveWeights, WEIGHT_PRESETS } from "./state.js";

describe("normalizeWeights", () => {
  it("always lands on exactly 100", () => {
    const w = normalizeWeights({ a: 1, b: 1, c: 1 });
    expect(Object.values(w).reduce((s, v) => s + v, 0)).toBe(100);
    expect(normalizeWeights({ a: 30, b: 30, c: 20, d: 12, e: 8 })).toEqual({ a: 30, b: 30, c: 20, d: 12, e: 8 });
    expect(normalizeWeights({ a: 50, b: 100 })).toEqual({ a: 33, b: 67 });
    expect(Object.values(normalizeWeights({ a: 0, b: 0, c: 0 })).reduce((s, v) => s + v, 0)).toBe(100);
  });
});

describe("weight presets", () => {
  it("all sum to 100 and fit the built-in rubric", () => {
    const names = Object.keys(currentWeights("h.test", "g/p").weights);
    for (const p of Object.values(WEIGHT_PRESETS)) {
      expect(Object.values(p.weights).reduce((s, v) => s + v, 0)).toBe(100);
      expect(presetFits(p.weights, names)).toBe(true);
    }
  });
});

describe("missingSteps + saveWeights", () => {
  const env = {};
  it("reports everything missing on a fresh machine", () => {
    expect(missingSteps({}, env)).toEqual(["forge", "llm"]);
    expect(missingSteps({ host: "github.com", projectPath: "o/r" }, env)).toEqual(["forge", "llm", "conventions", "zones", "weights"]);
  });

  it("clears steps as they're saved", () => {
    setSecret("forge:github.com", "ghp");
    saveConfig({ forges: [], llmProfiles: [{ name: "ol", provider: "ollama", model: "m" }], defaultLlmProfile: "ol" });
    expect(missingSteps({ host: "github.com", projectPath: "o/r" }, env)).toEqual(["conventions", "zones", "weights"]);

    saveConventions("github.com", "o/r", "# c\n");
    skipZones("github.com", "o/r");
    saveWeights("github.com", "o/r", null); // keep defaults — remembered
    expect(missingSteps({ host: "github.com", projectPath: "o/r" }, env)).toEqual([]);
  });

  it("writes a project rubric the loader accepts, picked up by resolveProjectFiles", () => {
    const out = saveWeights("github.com", "o/custom", WEIGHT_PRESETS.security!.weights)!;
    expect(resolveProjectFiles("github.com", "o/custom").rubric).toBe(out);
    expect(loadRubric(out).categories.find((c) => c.name === "security")?.weight).toBe(35);
    expect(currentWeights("github.com", "o/custom").fromRepo).toBe(false);
  });

  it("weights are personal: saved in your own folder (never the memory repo), and yours beat the team's file", () => {
    saveConfig({ forges: [], llmProfiles: [], sources: [{ name: "team", url: "/tmp/none", host: "github.com", projects: ["github.com/o/shared"], autoSync: true }] });
    const memo = sourceProjectDir(sourceDir("team"), projectKey("github.com", "o/shared"));
    mkdirSync(memo, { recursive: true });
    writeFileSync(join(memo, "rubric.yml"), readFileSync(currentWeights("github.com", "o/none").rubricPath, "utf8"));
    expect(resolveProjectFiles("github.com", "o/shared").rubric).toBe(join(memo, "rubric.yml"));
    const before = readFileSync(join(memo, "rubric.yml"), "utf8");
    const out = saveWeights("github.com", "o/shared", WEIGHT_PRESETS.security!.weights)!;
    expect(out).toBe(join(userProjectDir("github.com", "o/shared"), "rubric.yml"));
    expect(readFileSync(join(memo, "rubric.yml"), "utf8")).toBe(before);
    expect(resolveProjectFiles("github.com", "o/shared").rubric).toBe(out);
    expect(currentWeights("github.com", "o/shared").fromRepo).toBe(false);
    saveConfig({ forges: [], llmProfiles: [] });
  });

  it("saves the CI re-review round limit next to the weights", () => {
    expect(currentWeights("github.com", "o/rounds").maxRounds).toBe(0);
    const out = saveWeights("github.com", "o/rounds", currentWeights("github.com", "o/rounds").weights, undefined, 3)!;
    expect(loadRubric(out).rereview).toMatchObject({ enabled: true, max_rounds: 3 });
    expect(currentWeights("github.com", "o/rounds").maxRounds).toBe(3);
  });

  it("saves finding verification (voters, 0 = off) next to the weights", () => {
    expect(currentWeights("github.com", "o/verify").verifyVoters).toBe(0);
    const out = saveWeights("github.com", "o/verify", currentWeights("github.com", "o/verify").weights, undefined, undefined, 2)!;
    expect(loadRubric(out).verification).toMatchObject({ enabled: true, voters: 2, min_agree: 1 });
    expect(currentWeights("github.com", "o/verify").verifyVoters).toBe(2);
    saveWeights("github.com", "o/verify", currentWeights("github.com", "o/verify").weights, undefined, undefined, 0);
    expect(currentWeights("github.com", "o/verify").verifyVoters).toBe(0);
  });

  it("refuses weights that don't sum to 100", () => {
    expect(() => saveWeights("github.com", "o/bad", { security: 99 })).toThrow();
  });
});
