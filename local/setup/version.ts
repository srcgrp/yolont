import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** This install's version: the nearest package.json named "yolont" above this file (bundle or source checkout). */
export function ownVersion(from = dirname(fileURLToPath(import.meta.url))): string | undefined {
  for (let dir = from, i = 0; i < 5; dir = dirname(dir), i++) {
    const file = join(dir, "package.json");
    if (!existsSync(file)) continue;
    try {
      const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string };
      if (pkg.name === "yolont") return pkg.version;
    } catch {
      // unreadable: keep walking
    }
  }
  return undefined;
}

/** True when `latest` is a higher x.y.z than `current` (pre-release suffixes ignored). */
export function isNewer(latest: string, current: string): boolean {
  const parts = (v: string) => v.split(/[-+]/)[0]!.split(".").map((n) => Number(n) || 0);
  const [a, b] = [parts(latest), parts(current)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

/** The `latest` version on npm, or undefined when offline, slow, or opted out. Sends nothing but the GET. */
export async function latestVersion(timeoutMs = 1500): Promise<string | undefined> {
  if (process.env.YOLONT_NO_UPDATE_CHECK || process.env.CI) return undefined;
  try {
    const res = await fetch("https://registry.npmjs.org/yolont/latest", { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return undefined;
    return ((await res.json()) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

/** How this copy runs: npx cache, a global/local npm install, or a source checkout (tsx / alias). */
export function installKind(script = process.argv[1] ?? ""): "npx" | "npm" | "source" {
  if (/[\\/]_npx[\\/]/.test(script)) return "npx";
  if (/[\\/]node_modules[\\/]yolont[\\/]/.test(script) || /[\\/]bin[\\/]yolont$/.test(script)) return "npm";
  return "source";
}

/** Updates a global npm install. Returns false if npm failed (often EACCES on the global folder). */
export function installLatest(version: string): boolean {
  return spawnSync("npm", ["install", "-g", `yolont@${version}`], { stdio: "inherit", shell: process.platform === "win32" }).status === 0;
}
