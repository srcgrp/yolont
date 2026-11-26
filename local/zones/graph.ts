import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import madge from "madge";
import { computeReachable, type Zone, type ZoneGraph } from "../../src/zones/zones.js";

const CODE_FILE = /\.[cm]?[jt]sx?$/;

/**
 * Offline step (PERF_ZONES.md phase 4): needs a checkout of the *target* project, which
 * review time doesn't have locally — so it's run once by hand and written next to the
 * YAML. madge stays a local-only dependency; CI just reads the JSON it produced.
 */
export async function buildZoneGraph(repo: string, zones: Zone[]): Promise<ZoneGraph> {
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const repoFiles = git("ls-files").split("\n").filter((f) => CODE_FILE.test(f) && !f.endsWith(".d.ts"));
  const tsConfig = join(repo, "tsconfig.json");

  const result = await madge(
    repoFiles.map((f) => join(repo, f)),
    {
      baseDir: repo,
      fileExtensions: ["ts", "tsx", "js", "jsx", "mjs", "cjs"],
      tsConfig: existsSync(tsConfig) ? tsConfig : undefined,
      excludeRegExp: [/node_modules/],
      // Lazy routes (`import()`) are exactly what must NOT count as first-load; type-only
      // imports never reach the bundle.
      detectiveOptions: {
        es6: { skipAsyncImports: true, skipTypeImports: true },
        ts: { skipAsyncImports: true, skipTypeImports: true },
        tsx: { skipAsyncImports: true, skipTypeImports: true },
      },
    },
  );

  let sha: string | null = null;
  try {
    sha = git("rev-parse", "HEAD").trim();
  } catch {
    // not fatal — sha is only shown as "graph from <sha>" at review time
  }
  return { generated_at: new Date().toISOString(), sha, reachable: computeReachable(zones, repoFiles, result.obj()) };
}
