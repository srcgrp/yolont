import { describe, expect, it } from "vitest";
import { agentSetups, mcpCommand } from "./agents.js";

describe("coding agent setup", () => {
  it("starts the server the way this copy was installed", () => {
    expect(mcpCommand("npm")).toEqual({ command: "yolont", args: ["mcp"] });
    expect(mcpCommand("npx")).toEqual({ command: "npx", args: ["-y", "yolont", "mcp"] });
    const src = mcpCommand("source", "/home/u/yolont/local/cli.ts");
    expect(src.args).toEqual(["/home/u/yolont/local/cli.ts", "mcp"]);
  });

  it("Claude Code: user scope, stdio, the command after --", () => {
    const claude = agentSetups({ command: "yolont", args: ["mcp"] }).find((a) => a.id === "claude")!;
    expect(claude.run!.args).toEqual(["mcp", "add", "--scope", "user", "--transport", "stdio", "yolont", "--", "yolont", "mcp"]);
  });

  it("VS Code: --add-mcp with a named stdio entry", () => {
    const vscode = agentSetups({ command: "yolont", args: ["mcp"] }).find((a) => a.id === "vscode")!;
    expect(JSON.parse(vscode.run!.args[1]!)).toEqual({ name: "yolont", type: "stdio", command: "yolont", args: ["mcp"] });
  });
});
