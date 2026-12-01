import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installKind } from "./version.js";

/** How a coding agent should start `yolont mcp` for this install (npm, npx or a source checkout). */
export function mcpCommand(kind = installKind(), script = process.argv[1] ?? ""): { command: string; args: string[] } {
  if (kind === "npm") return { command: "yolont", args: ["mcp"] };
  if (kind === "npx") return { command: "npx", args: ["-y", "yolont", "mcp"] };
  // Source checkout: the local tsx runs cli.ts directly (no alias: agents don't read your shell rc).
  const local = join(dirname(fileURLToPath(import.meta.url)), "..");
  const tsx = join(local, "node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
  const cli = script.endsWith("cli.ts") ? script : join(local, "cli.ts");
  return { command: existsSync(tsx) ? tsx : "tsx", args: [cli, "mcp"] };
}

export interface AgentSetup {
  id: string;
  label: string;
  /** The agent's own CLI command that registers the server, when that's documented. */
  run?: { bin: string; args: string[] };
  /** What to paste when there's no CLI (or it isn't installed). */
  manual: string;
}

/**
 * Only Claude Code and VS Code have install commands here: their docs were checked
 * (2026-12-01). Other agents get the generic stdio entry to add in their MCP settings,
 * rather than a config path we'd be guessing.
 */
export function agentSetups(cmd = mcpCommand()): AgentSetup[] {
  const entry = { type: "stdio", command: cmd.command, args: cmd.args };
  const generic = JSON.stringify({ mcpServers: { yolont: entry } }, null, 2);
  return [
    {
      id: "claude",
      label: "Claude Code",
      run: { bin: "claude", args: ["mcp", "add", "--scope", "user", "--transport", "stdio", "yolont", "--", cmd.command, ...cmd.args] },
      manual: `claude mcp add --scope user --transport stdio yolont -- ${[cmd.command, ...cmd.args].join(" ")}`,
    },
    {
      id: "vscode",
      label: "VS Code (Copilot)",
      run: { bin: "code", args: ["--add-mcp", JSON.stringify({ name: "yolont", ...entry })] },
      manual: `In .vscode/mcp.json:\n${JSON.stringify({ servers: { yolont: entry } }, null, 2)}`,
    },
    { id: "other", label: "Cursor, Codex or another agent", manual: `Add a stdio MCP server named "yolont" in the agent's MCP settings. Most take this shape:\n${generic}` },
  ];
}

/** True when `bin` runs on this machine (agents' CLIs are optional). */
export const onPath = (bin: string): boolean =>
  spawnSync(bin, ["--version"], { stdio: "ignore", shell: process.platform === "win32", timeout: 10_000 }).status === 0;
