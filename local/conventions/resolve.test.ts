import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { remoteProjectPath, resolveProjectFiles } from "./resolve.js";
import { DEFAULT_RUBRIC_PATH, userProjectDir } from "../paths.js";

describe("remoteProjectPath", () => {
  it("parses ssh, https, ports and .git suffixes", () => {
    expect(remoteProjectPath("git@gitlab.example.com:Group/Sub/App.git")).toBe("group/sub/app");
    expect(remoteProjectPath("https://github.com/owner/repo")).toBe("owner/repo");
    expect(remoteProjectPath("ssh://git@host:2222/g/p.git")).toBe("g/p");
  });
});

describe("resolveProjectFiles", () => {
  // YOLONT_CONFIG_DIR is pointed at a temp dir in vitest.config.ts, so this never touches ~/.config.
  function checkout(origin: string) {
    const repo = mkdtempSync(join(tmpdir(), "yolont-repo-"));
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "remote", "add", "origin", origin]);
    return repo;
  }

  it("prefers the project's own .yolont/ over the user dir, and falls back to the built-in rubric", () => {
    const userDir = userProjectDir("https://gl.test", "g/app");
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, "conventions.md"), "user");
    writeFileSync(join(userDir, "zones.yaml"), "zones: []");

    const repo = checkout("git@gl.test:g/app.git");
    mkdirSync(join(repo, ".yolont"));
    writeFileSync(join(repo, ".yolont", "conventions.md"), "repo");

    const files = resolveProjectFiles("https://gl.test", "g/app", repo);
    expect(files.conventions).toBe(join(repo, ".yolont", "conventions.md"));
    expect(files.zones).toBe(join(userDir, "zones.yaml"));
    expect(files.rubric).toBe(DEFAULT_RUBRIC_PATH);
  });

  it("ignores .yolont/ of a checkout belonging to a different project", () => {
    const repo = checkout("git@gl.test:g/other.git");
    mkdirSync(join(repo, ".yolont"));
    writeFileSync(join(repo, ".yolont", "conventions.md"), "other");
    expect(resolveProjectFiles("https://gl.test", "g/nothing-here", repo).conventions).toBeNull();
  });
});
