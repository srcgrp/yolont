import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCoachServer } from "./server.js";

let repo: string;
let client: Client;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content[0]!.text, isError: !!r.isError };
};

beforeAll(async () => {
  delete process.env.CLAUDE_PROJECT_DIR; // set when the tests themselves run inside Claude Code
  // A throwaway checkout: main with one commit, then a fix/ branch with committed + unstaged + untracked work.
  repo = mkdtempSync(join(tmpdir(), "yolont-mcp-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("remote", "add", "origin", "git@github.com:acme/shop.git");
  mkdirSync(join(repo, ".yolont"));
  writeFileSync(join(repo, ".yolont", "conventions.md"), "# Conventions\n- Use the '@/lib' alias, never relative imports into lib.\n");
  writeFileSync(join(repo, ".yolont", "zones.yaml"), "zones:\n  - id: payments\n    level: red\n    paths: ['src/pay/**']\n    why: charges cards\n    watch_for: [retries of non-idempotent calls]\n");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-qb", "fix/retry");
  mkdirSync(join(repo, "src", "pay"), { recursive: true });
  writeFileSync(join(repo, "src", "pay", "retry.ts"), "export const retry = 1;\n");
  git("add", ".");
  git("commit", "-qm", "fix: stop double charge");
  writeFileSync(join(repo, "a.ts"), `export const a = 2;\nexport const k = "AKIA${"Z2QXRNEWJV7PLM4D"}";\n`); // unstaged
  writeFileSync(join(repo, "new.ts"), "x\n"); // untracked

  const [ct, st] = InMemoryTransport.createLinkedPair();
  await createCoachServer(repo).connect(st);
  client = new Client({ name: "test", version: "1" });
  await client.connect(ct);
});

afterAll(async () => {
  await client.close();
  rmSync(repo, { recursive: true, force: true });
});

describe("yolont mcp", () => {
  it("offers two read-only tools and the check prompt", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["yolont_check_my_changes", "yolont_guidelines"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(["yolont-check"]);
  });

  it("guidelines: the repo's conventions and the zones of the given files", async () => {
    const r = await call("yolont_guidelines", { files: ["src/pay/retry.ts"] });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("github.com/acme/shop");
    expect(r.text).toContain("'@/lib' alias");
    expect(r.text).toContain("[red] payments");
    expect(r.text).toContain("retries of non-idempotent calls");
    expect(r.text).toContain("github.com isn't set up in Yolont"); // no forge set up: no personal memory, never guessed
  });

  it("check_my_changes: committed + unstaged work, untracked listed, type from the branch, zones, secrets", async () => {
    const r = await call("yolont_check_my_changes");
    expect(r.isError).toBe(false);
    expect(r.text).toContain("fix/retry vs origin/main");
    expect(r.text).toContain("2 file(s)"); // src/pay/retry.ts (committed) + a.ts (unstaged)
    expect(r.text).toContain("Untracked (not checked");
    expect(r.text).toContain("new.ts");
    expect(r.text).toContain("Change type: Bug fix");
    expect(r.text).toContain("regression test");
    expect(r.text).toContain("Zones you touched");
    expect(r.text).toMatch(/## Secrets: (✗ 1 possible secret|⚠ the scan didn't run)/);
  });

  it("finds the project from the client's roots when not started in it", async () => {
    const { ListRootsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createCoachServer(tmpdir()).connect(st);
    const rooted = new Client({ name: "rooted", version: "1" }, { capabilities: { roots: {} } });
    rooted.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(repo).href, name: "shop" }] }));
    await rooted.connect(ct);
    const r = (await rooted.callTool({ name: "yolont_guidelines", arguments: {} })) as { content: { text: string }[] };
    expect(r.content[0]!.text).toContain("github.com/acme/shop");
    await rooted.close();
  });

  it("refuses a base that git would read as an option", async () => {
    const r = await call("yolont_check_my_changes", { base: "--output=/tmp/x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Not a branch name");
  });
});
