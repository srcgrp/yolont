import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ownVersion } from "../setup/version.js";
import { checkMyChanges, guidelines } from "./coach.js";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const failed = (err: unknown) => ({ ...text(`Yolont: ${(err as Error).message}`), isError: true });
const repoArg = z.string().optional().describe("Path to the project checkout. Default: the directory the agent started the server in.");

/** The coach: two read-only tools and one prompt. No LLM call, no score, nothing stored or posted. */
export function createCoachServer(cwd = process.cwd()): McpServer {
  const server = new McpServer({ name: "yolont", version: ownVersion() ?? "0.0.0" });
  /**
   * Which checkout: the tool's `repo` arg, else the project the agent says it's in
   * (CLAUDE_PROJECT_DIR, then the client's first file:// root), else where we were started.
   */
  const at = async (repo?: string): Promise<string> => {
    if (repo) return resolve(cwd, repo);
    if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
    if (server.server.getClientCapabilities()?.roots) {
      const roots = await server.server.listRoots().catch(() => ({ roots: [] }));
      const root = roots.roots.find((r) => r.uri.startsWith("file://"));
      if (root) return fileURLToPath(root.uri);
    }
    return cwd;
  };

  server.registerTool(
    "yolont_guidelines",
    {
      title: "Team guidelines",
      description:
        "This project's coding conventions, its risky zones (what runs on every request or can't be undone, and what to watch for there), and the lessons from past reviews of YOUR PRs. Call it before or while writing code. Pass the files you plan to touch to see only their zones.",
      inputSchema: { files: z.array(z.string()).optional().describe("Repo-relative paths you will change."), repo: repoArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ files, repo }) => guidelines(await at(repo), files).then(text, failed),
  );

  server.registerTool(
    "yolont_check_my_changes",
    {
      title: "Pre-PR checklist",
      description:
        "A checklist for your local branch before you open a PR: a local secret scan, size, change-type checks (e.g. a bug fix needs a regression test), the zones you touched, the team conventions, and your past review lessons. Covers committed, staged and unstaged changes against the base branch. Check the diff against each item, fix what fails, call again. It doesn't score anything.",
      inputSchema: {
        base: z.string().optional().describe("Base branch to compare with, e.g. origin/main. Default: origin's default branch."),
        fetch: z.boolean().optional().describe("git fetch the base first (may need network/VPN). Default false."),
        repo: repoArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ base, fetch, repo }) => checkMyChanges(await at(repo), { base, fetch }).then(text, failed),
  );

  server.registerPrompt(
    "yolont-check",
    { title: "Check my changes with Yolont", description: "Check the current branch against the team's conventions, zones and your past lessons, and fix what fails." },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: "Call the yolont_check_my_changes tool. Then read the diff it names and check it against every section: secrets, size, the change type's checks, each zone's 'watch for', each team convention, and my past lessons. List what fails with file:line, fix each one (ask me first if a fix changes behavior), and call yolont_check_my_changes again until nothing fails. Don't invent rules that aren't in the checklist.",
          },
        },
      ],
    }),
  );

  return server;
}

/** `yolont mcp`: stdio only. stdout carries the protocol, so stray console output goes to stderr. */
export async function runMcpServer(): Promise<void> {
  console.log = console.info = console.debug = console.error;
  await createCoachServer().connect(new StdioServerTransport());
}
