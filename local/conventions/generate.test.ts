import { execFileSync } from "node:child_process";
import { loadConfig, saveConfig } from "../config/config.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SecretsScanResult } from "../../src/checks/secrets.js";
import {
  currentConventions,
  denied,
  detectStack,
  dirTree,
  localSource,
  normalizePastedPath,
  parseGenerated,
  pickFiles,
  readSections,
  renderPrompt,
  saveConventions,
  scrubPrompt,
  sourceDirs,
  suggestConventions,
} from "./generate.js";

const has = gitAvailable();
function gitAvailable() {
  try {
    execFileSync("git", ["--version"]);
    return true;
  } catch {
    return false;
  }
}

describe("file picking", () => {
  it("never picks secrets, lockfiles, binaries or vendored code", () => {
    for (const f of [".env", ".env.local", "config/.env.prod", "certs/server.pem", "id_rsa", "deploy/credentials.json", "secrets.yaml", "package-lock.json", "yarn.lock", "Cargo.lock", "go.sum", "logo.png", "node_modules/x/index.js", "dist/app.js", "a.min.js"]) {
      expect(denied(f), f).toBe(true);
    }
    for (const f of ["src/block.ts", "src/secretary.ts", "README.md", "package.json"]) expect(denied(f), f).toBe(false);
  });

  it("puts instruction files and configs first, then spreads samples across dirs", () => {
    const picked = pickFiles(["src/a/x.ts", "src/a/y.ts", "src/b/z.ts", "lib/q.go", "src/a/x.test.ts", "README.md", "AGENTS.md", "tsconfig.json", ".env"], 3, 1);
    expect(picked.slice(0, 3)).toEqual(["AGENTS.md", "README.md", "tsconfig.json"]);
    expect(picked.slice(3, 6).sort()).toEqual(["lib/q.go", "src/a/x.ts", "src/b/z.ts"]);
    expect(picked).toContain("src/a/x.test.ts");
    expect(picked).not.toContain(".env");
  });

  it("with chosen folders, samples come only from them — each folder gets its share", () => {
    const files = ["README.md", "src/features/cart/a.ts", "src/features/cart/b.ts", "src/features/user/c.ts", "src/legacy/old.ts", "src/legacy/old2.ts", "lib/x.ts"];
    const picked = pickFiles(files, 6, 2, ["src/features/cart", "src/features/user"]);
    expect(picked).toContain("README.md"); // instruction/config files always included
    expect(picked).toEqual(expect.arrayContaining(["src/features/cart/a.ts", "src/features/user/c.ts"]));
    expect(picked.some((f) => f.startsWith("src/legacy/") || f.startsWith("lib/"))).toBe(false);
  });

  it("lists source folders busiest first, never denied ones", () => {
    const dirs = sourceDirs(["src/a/x.ts", "src/a/y.ts", "src/b/z.ts", "node_modules/p/i.js", "docs/readme.md"]);
    expect(dirs[0]).toEqual({ dir: "src", count: 3 });
    expect(dirs.map((d) => d.dir)).toEqual(["src", "src/a", "src/b"]);
  });

  it("tree is folders only, depth-limited", () => {
    expect(dirTree(["a/b/c/d/e.ts", "a/f.ts", "x.ts"]).split("\n")).toEqual(["a/", "a/b/", "a/b/c/"]);
  });
});

describe("detectStack + suggest", () => {
  it("reads root manifests", async () => {
    const files: Record<string, string> = { "package.json": JSON.stringify({ dependencies: { react: "1", next: "1" }, devDependencies: { typescript: "5" } }), "pyproject.toml": "fastapi = '*'" };
    const stack = await detectStack(Object.keys(files), async (p) => files[p] ?? null);
    expect(stack).toEqual(expect.arrayContaining(["node", "react", "nextjs", "typescript", "python", "fastapi"]));
    expect(stack).not.toContain("node-api");
  });

  it("suggests another project's conventions when its stack words match, else default.md", () => {
    saveConventions("github.com", "o/go-svc", "# Go service\n- Use go modules; errors wrapped with fmt.Errorf.\n");
    expect(suggestConventions(["go"])).toMatch(/o\/go-svc\/conventions\.md$/);
    expect(suggestConventions(["haskell"])).toMatch(/default\.md$/);
  });
});

describe("scrubPrompt", () => {
  const sections = [
    { path: "README.md", text: "hello\nworld" },
    { path: "src/leak.ts", text: "line1\nconst k = 'AKIA...'\n" },
  ];

  it("maps a hit back to its file, drops it, and rescans", async () => {
    const scanned: string[] = [];
    const scan = async (text: string): Promise<SecretsScanResult> => {
      scanned.push(text);
      const line = text.split("\n").findIndex((l) => l.includes("AKIA")) + 1;
      return { score: line ? 0 : 100, findings: line ? [{ ruleId: "aws", file: "x", line, description: "" }] : [], scannerFailed: false };
    };
    const r = await scrubPrompt("h/p", [], "src/", sections, scan);
    expect(r.dropped).toEqual(["src/leak.ts"]);
    expect(r.prompt).not.toContain("AKIA");
    expect(r.prompt).toContain("=== README.md ===");
    expect(scanned).toHaveLength(2);
    expect(scanned[1]).toBe(r.prompt); // the exact string sent was the one scanned
  });

  it("line ranges cover each file block", () => {
    const { prompt, ranges } = renderPrompt("h/p", [], "", sections);
    const lines = prompt.split("\n");
    for (const r of ranges) expect(lines[r.start - 1]).toBe(`=== ${r.path} ===`);
  });

  it("refuses when a hit is outside every file block", async () => {
    const scan = async (): Promise<SecretsScanResult> => ({ score: 0, findings: [{ ruleId: "x", file: "", line: 1, description: "" }], scannerFailed: false });
    await expect(scrubPrompt("h/p", [], "", sections, scan)).rejects.toThrow(/outside any file/);
  });

  it("reports a scanner failure instead of passing silently", async () => {
    const scan = async (): Promise<SecretsScanResult> => ({ score: 0, findings: [], scannerFailed: true, scannerError: "ENOENT" });
    expect((await scrubPrompt("h/p", [], "", sections, scan)).scannerFailed).toBe(true);
  });
});

describe("normalizePastedPath", () => {
  const h = "/home/u";
  it("accepts every way a path arrives by paste or drag", () => {
    expect(normalizePastedPath("/a/my dir/c.md", h)).toBe("/a/my dir/c.md");
    expect(normalizePastedPath("  '/a/my dir/c.md' \n", h)).toBe("/a/my dir/c.md");
    expect(normalizePastedPath('"/a/my dir/c.md"', h)).toBe("/a/my dir/c.md");
    expect(normalizePastedPath("/a/my\\ dir/c.md", h)).toBe("/a/my dir/c.md");
    expect(normalizePastedPath("file:///a/my%20dir/c.md", h)).toBe("/a/my dir/c.md");
    expect(normalizePastedPath("\x1b[200~/a/c.md\x1b[201~", h)).toBe("/a/c.md");
    expect(normalizePastedPath("~/c.md", h)).toBe("/home/u/c.md");
    expect(normalizePastedPath("rel/c.md", h)).toBe("rel/c.md");
  });
});

describe("generated output + saving", () => {
  it("parses summary and conventions, stripping a code fence", () => {
    const r = parseGenerated("<summary>- a TS app</summary>\n<conventions>\n```markdown\n# C\n- rule\n```\n</conventions>");
    expect(r.summary).toBe("- a TS app");
    expect(r.conventions).toBe("# C\n- rule\n");
    expect(parseGenerated("# just the file").conventions).toBe("# just the file\n");
  });

  it("refuses over the limit (300, or conventionsMaxLines); saved file is what resolveProjectFiles picks up", () => {
    expect(() => saveConventions("github.com", "o/big", "x\n".repeat(301))).toThrow(/301 lines; the limit is 300/);
    const out = saveConventions("github.com", "o/ok", "x\n".repeat(300));
    expect(currentConventions("github.com", "o/ok")).toEqual({ path: out, fromRepo: false });
    saveConfig({ ...loadConfig(), conventionsMaxLines: 50 });
    expect(() => saveConventions("github.com", "o/ok", "x\n".repeat(51))).toThrow(/limit is 50/);
    saveConfig({ ...loadConfig(), conventionsMaxLines: undefined });
  });
});

describe.skipIf(!has)("localSource", () => {
  it("lists tracked files and refuses to follow symlinks", async () => {
    const repo = mkdtempSync(join(tmpdir(), "yolont-repo-"));
    const outside = mkdtempSync(join(tmpdir(), "yolont-outside-"));
    writeFileSync(join(outside, "id"), "PRIVATE");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(repo, ".gitignore"), "ignored.ts\n");
    writeFileSync(join(repo, "ignored.ts"), "nope");
    symlinkSync(join(outside, "id"), join(repo, "src", "link.ts"));
    execFileSync("git", ["-C", repo, "init", "-q"]);
    execFileSync("git", ["-C", repo, "add", "-A"]);
    const src = localSource(repo);
    const files = await src.files();
    expect(files.sort()).toEqual([".gitignore", "src/a.ts", "src/link.ts"]);
    const sections = await readSections(src, files);
    expect(sections.map((s) => s.path)).not.toContain("src/link.ts");
    expect(sections.find((s) => s.path === "src/a.ts")?.text).toBe(readFileSync(join(repo, "src", "a.ts"), "utf8"));
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
});
