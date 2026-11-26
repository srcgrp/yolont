import { afterEach, describe, expect, it, vi } from "vitest";
import { filterNoiseWithJev } from "../src/llm/jevValidate.js";
import type { LlmCategoryResult } from "../src/llm/schema.js";

const diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n x\n+y\n";
const env = { TYPESAFE_API_KEY: "k" };
const cats = (...files: (string | undefined)[]): LlmCategoryResult[] => [
  { category: "bugs", summary: "", findings: files.map((file, i) => ({ severity: "major" as const, file, issue: `i${i}` })) },
];
const issues = (r: LlmCategoryResult[]) => r[0]!.findings.map((f) => f.issue);

function jevReturns(body: unknown) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("filterNoiseWithJev", () => {
  it("skips Jev entirely when JEV_DISABLED=1, even with a key", async () => {
    const fetchMock = jevReturns({ answers: {} });
    const input = cats("src/ghost.ts");
    expect(await filterNoiseWithJev(input, diff, { ...env, JEV_DISABLED: "1" })).toBe(input);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("drops findings below the threshold and keeps those at it", async () => {
    jevReturns({ answers: { "0_0": { noul: 0.49 }, "0_1": { noul: 0.5 } } });
    expect(issues(await filterNoiseWithJev(cats("src/a.ts", "src/a.ts"), diff, env))).toEqual(["i1"]);
  });

  it("drops a file absent from the diff before asking Jev, tolerating a b/ prefix", async () => {
    const fetchMock = jevReturns({ answers: {} });
    const result = await filterNoiseWithJev(cats("src/ghost.ts", "b/src/a.ts", undefined), diff, env);
    expect(issues(result)).toEqual(["i1", "i2"]);
    expect(Object.keys(JSON.parse(fetchMock.mock.calls[0]![1].body).questions)).toEqual(["0_0", "0_1"]);
  });

  it("still applies the file check when Jev is down, without dropping the rest", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    expect(issues(await filterNoiseWithJev(cats("src/ghost.ts", "src/a.ts"), diff, env))).toEqual(["i1"]);
  });

  it("fails open on a 200 with no answers, or a non-numeric score", async () => {
    jevReturns({});
    expect(issues(await filterNoiseWithJev(cats("src/a.ts"), diff, env))).toEqual(["i0"]);
    jevReturns({ answers: { "0_0": { noul: "low" } } });
    expect(issues(await filterNoiseWithJev(cats("src/a.ts"), diff, env))).toEqual(["i0"]);
  });

  it("falls back to the default on a garbage threshold instead of dropping everything", async () => {
    jevReturns({ answers: { "0_0": { noul: 0.9 } } });
    expect(issues(await filterNoiseWithJev(cats("src/a.ts"), diff, { ...env, JEV_NOISE_THRESHOLD: "high" }))).toEqual(["i0"]);
  });

  it("does nothing without an API key", async () => {
    const input = cats("src/ghost.ts");
    expect(await filterNoiseWithJev(input, diff, {})).toBe(input);
  });
});

describe("filterNoiseWithJev focus", () => {
  it("tells Jev about the reviewer's focus only when one is given", async () => {
    const fetchMock = jevReturns({ answers: {} });
    await filterNoiseWithJev(cats("src/a.ts"), diff, env, undefined, "dependency injection");
    await filterNoiseWithJev(cats("src/a.ts"), diff, env);
    const q = (n: number) => JSON.parse(fetchMock.mock.calls[n]![1].body).questions["0_0"].instructions as string;
    expect(q(0)).toContain("focus on: dependency injection");
    expect(q(1)).not.toContain("focus on");
  });
});
