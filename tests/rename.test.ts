import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** paths.ts in a fresh process whose XDG dirs point at a temp folder (never the real ones). */
function pathsIn(home: string, extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = { PATH: process.env.PATH!, HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), ...extraEnv };
  const out = execFileSync(process.execPath, ["--import", new URL("../local/node_modules/tsx/dist/esm/index.mjs", import.meta.url).href, "-e", `import("./local/paths.ts").then((m) => console.log(JSON.stringify({ c: m.CONFIG_DIR, d: m.DATA_DIR, db: m.DB_PATH, k: process.env.YOLONT_NO_KEYCHAIN ?? null })))`], { env, encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").at(-1)!) as { c: string; d: string; db: string; k: string | null };
}

describe("renamed from Ethos", () => {
  it("takes over the old folders and DB once, and keeps old env names working", () => {
    const home = mkdtempSync(join(tmpdir(), "yolont-rename-"));
    mkdirSync(join(home, "config", "ethos"), { recursive: true });
    writeFileSync(join(home, "config", "ethos", "config.yaml"), "forges: []\n");
    mkdirSync(join(home, "data", "ethos", "sources", "team"), { recursive: true });
    writeFileSync(join(home, "data", "ethos", "ethos.db"), "db");
    writeFileSync(join(home, "data", "ethos", "ethos.db-wal"), "wal");

    const p = pathsIn(home, { ETHOS_NO_KEYCHAIN: "1" });
    expect(p.c).toBe(join(home, "config", "yolont"));
    expect(readFileSync(join(p.c, "config.yaml"), "utf8")).toBe("forges: []\n");
    expect(p.db).toBe(join(home, "data", "yolont", "yolont.db"));
    expect(readFileSync(p.db, "utf8")).toBe("db");
    expect(readFileSync(`${p.db}-wal`, "utf8")).toBe("wal");
    expect(existsSync(join(home, "data", "yolont", "sources", "team"))).toBe(true);
    expect(existsSync(join(home, "config", "ethos"))).toBe(false);
    expect(p.k).toBe("1");
    // A second run changes nothing.
    expect(pathsIn(home)).toMatchObject({ c: p.c, db: p.db });
  });

  it("never touches anything when the folders are overridden", () => {
    const home = mkdtempSync(join(tmpdir(), "yolont-rename-"));
    mkdirSync(join(home, "config", "ethos"), { recursive: true });
    const p = pathsIn(home, { YOLONT_CONFIG_DIR: join(home, "sandbox") });
    expect(p.c).toBe(join(home, "sandbox"));
    expect(existsSync(join(home, "config", "ethos"))).toBe(true);
  });
});
