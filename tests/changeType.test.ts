import { describe, expect, it } from "vitest";
import { CHANGE_TYPE_CHECKS, changeTypePromptSection, classifyChange, guessForSteer, hintFromMr, parseChangeTypeMode } from "../src/changeType.js";
import { buildReviewPrompt } from "../src/llm/provider.js";
import { LlmReviewResponseSchema } from "../src/llm/schema.js";

describe("change type", () => {
  it("reads free hints from the title, branch and labels", () => {
    expect(hintFromMr({ title: "fix(api): null user" })?.type).toBe("bugfix");
    expect(hintFromMr({ title: "Draft: feat!: new login" })?.type).toBe("feature");
    expect(hintFromMr({ title: "chore(deps): bump vite" })?.type).toBe("chore");
    expect(hintFromMr({ title: 'Revert "add cache"' })?.type).toBe("revert");
    expect(hintFromMr({ title: "Rename helpers", sourceBranch: "refactor/helpers" })).toMatchObject({ type: "refactor", reason: "branch refactor/helpers" });
    expect(hintFromMr({ title: "Speed up list", labels: ["type::performance"] })?.type).toBe("performance");
    expect(hintFromMr({ title: "Fix the login page", sourceBranch: "main", labels: ["frontend"] })).toBeNull(); // a word, not a prefix
    expect(hintFromMr({ title: "Bump vite", sourceBranch: "dependabot/npm_and_yarn/vite-5" })?.type).toBe("chore");
    expect(hintFromMr({ title: "Dark mode", labels: ["enhancement"] })?.type).toBe("feature");
  });

  it("steer: a hint skips the LLM; otherwise the classifier answers, and a bad answer means no type", async () => {
    let calls = 0;
    const complete = async () => (calls++, 'Sure: {"type": "refactor", "reason": "renames only"}');
    expect(await guessForSteer(complete, { title: "fix: x" }, "", [])).toMatchObject({ type: "bugfix", from: "hint" });
    expect(calls).toBe(0);
    expect(await classifyChange(complete, { title: "Tidy" }, "diff", ["a.ts"])).toEqual({ type: "refactor", reason: "renames only", from: "llm" });
    expect(await guessForSteer(async () => "no idea", { title: "Tidy" }, "", [])).toBeNull();
  });

  it("the author can't pick a lighter review: docs/tests/chore/ci only when every file fits", async () => {
    const said = (t: string) => async () => `{"type": "${t}", "reason": "r"}`;
    expect(await guessForSteer(said("feature"), { title: "docs: tweak" }, "", ["README.md", "docs/a.md"])).toMatchObject({ type: "docs", from: "hint" });
    expect(await guessForSteer(said("feature"), { title: "docs: tweak" }, "", ["README.md", "src/payment.ts"])).toMatchObject({ type: "feature", from: "llm" });
    expect(await guessForSteer(said("docs"), { title: "Small tweak" }, "", ["src/payment.ts"])).toMatchObject({ type: "mixed" });
    expect(await guessForSteer(said("x"), { title: "chore(deps): bump", sourceBranch: "renovate/vite" }, "", ["package.json", "pnpm-lock.yaml"])).toMatchObject({ type: "chore" });
    expect(await guessForSteer(said("feature"), { title: "test: cover login" }, "", ["src/login.test.ts", "tests/e2e/login.spec.ts"])).toMatchObject({ type: "tests" });
  });

  it("puts the type's checks in the prompt (steer) or asks for it (label), never both", () => {
    const base = { diff: "d", truncated: false, conventions: "", categories: [{ name: "c", description: "x" }], authorHistorySummary: "" };
    expect(buildReviewPrompt({ ...base, changeType: "refactor" })).toContain(CHANGE_TYPE_CHECKS.refactor);
    expect(buildReviewPrompt({ ...base, askChangeType: true })).toContain("Also fill change_type");
    expect(buildReviewPrompt(base)).not.toMatch(/change_type|Change type/);
    expect(changeTypePromptSection({ steer: "docs", ask: true })).not.toContain("Also fill");
  });

  it("a mangled change_type never fails the review", () => {
    const r = LlmReviewResponseSchema.parse({ categories: [], change_type: { type: "nonsense", reason: 1 } });
    expect(r.change_type).toBeUndefined();
    expect(parseChangeTypeMode("steer")).toBe("steer");
    expect(parseChangeTypeMode(undefined)).toBe("label");
    expect(parseChangeTypeMode("whatever")).toBe("label");
  });
});
