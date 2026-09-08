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
