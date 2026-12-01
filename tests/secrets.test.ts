import { describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({
  execFile: (
    _cmd: string,
    _args: string[],
    _opts: unknown,
    callback: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
  ) => {
    callback(new Error("spawn gitleaks ENOENT"));
  },
}));

describe("scanDiffForSecrets", () => {
  it("marks a missing/broken gitleaks binary as scannerFailed, not a confirmed secret", async () => {
    // Mocked rather than relying on the local machine's PATH: whether gitleaks happens
    // to be installed here shouldn't change what this test proves. The bug this guards
    // against is real either way — a missing/crashing binary used to render as "1
    // potential secret(s) found... rotate them", a false positive on tooling failure.
    const { scanDiffForSecrets } = await import("../src/checks/secrets.js");
    const result = await scanDiffForSecrets("+ const x = 1;\n");
    expect(result.scannerFailed).toBe(true);
    expect(result.findings).toHaveLength(0);
    expect(result.scannerError).toBeTruthy();
  });
});

describe("locateInDiff", () => {
  it("maps a patch line back to the changed file and its line", async () => {
    const { locateInDiff } = await import("../src/checks/secrets.js");
    const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +10,3 @@\n const a = 1;\n-const old = 2;\n+const b = 3;\ndiff --git a/c.ts b/c.ts\n--- a/c.ts\n+++ b/c.ts\n@@ -5,1 +20,2 @@\n x\n+const k = 1;\n";
    expect(locateInDiff(diff, 7)).toEqual({ file: "a.ts", line: 11 }); // +const b
    expect(locateInDiff(diff, 6)).toEqual({ file: "a.ts", line: 2 }); // -const old (old-file line)
    expect(locateInDiff(diff, 13)).toEqual({ file: "c.ts", line: 21 });
  });
});
