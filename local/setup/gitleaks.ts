import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_DIR } from "../paths.js";

/**
 * gitleaks is a Go binary, not an npm package, so `npm install` can't bring it. Instead of a
 * postinstall download (skipped by --ignore-scripts and npx, and a supply-chain smell), the
 * wizard offers to fetch one pinned official release, verified against these SHA-256 sums
 * (copied from that release's checksums.txt), into Yolont's own data dir.
 */
export const GITLEAKS_VERSION = "8.30.1";
const SHA256: Record<string, string> = {
  darwin_arm64: "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
  darwin_x64: "dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709",
  linux_arm64: "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
  linux_x64: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
  windows_arm64: "b95f5e4f5c425cedca7ee203d9afd29597e692c4924a12ed42f970537c72cc0f",
  windows_x64: "d29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e",
};

const win = process.platform === "win32";
export const LOCAL_GITLEAKS = join(DATA_DIR, "bin", win ? "gitleaks.exe" : "gitleaks");

/** Prefer our downloaded copy when there is one (src/checks/secrets.ts reads YOLONT_GITLEAKS). */
export function useLocalGitleaks(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.YOLONT_GITLEAKS && existsSync(LOCAL_GITLEAKS)) env.YOLONT_GITLEAKS = LOCAL_GITLEAKS;
}

export const gitleaksWorks = (): boolean => spawnSync(process.env.YOLONT_GITLEAKS || "gitleaks", ["version"], { stdio: "ignore" }).status === 0;

/** The release asset for this machine, or undefined when there's no official build for it. */
export function gitleaksAsset(platform = process.platform, arch = process.arch): { name: string; sha256: string } | undefined {
  const os = platform === "win32" ? "windows" : platform;
  const key = `${os}_${arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : arch}`;
  const sha256 = SHA256[key];
  return sha256 ? { name: `gitleaks_${GITLEAKS_VERSION}_${key}.${os === "windows" ? "zip" : "tar.gz"}`, sha256 } : undefined;
}

/** Downloads, checks the SHA-256, unpacks into DATA_DIR/bin. Throws on any mismatch; nothing is kept then. */
export async function installGitleaks(): Promise<string> {
  const asset = gitleaksAsset();
  if (!asset) throw new Error(`No official gitleaks build for ${process.platform}/${process.arch}.`);
  const res = await fetch(`https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${asset.name}`, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== asset.sha256) throw new Error(`Checksum mismatch for ${asset.name} (got ${got}). Not installed.`);

  const dir = mkdtempSync(join(tmpdir(), "yolont-gitleaks-dl-"));
  try {
    const archive = join(dir, asset.name);
    writeFileSync(archive, bytes);
    const exe = win ? "gitleaks.exe" : "gitleaks";
    // bsdtar (macOS, Windows 10+) reads .zip too; GNU tar on Linux gets .tar.gz.
    const tar = spawnSync("tar", ["-xf", archive, "-C", dir, exe], { stdio: "ignore" });
    if (tar.status !== 0 || !existsSync(join(dir, exe))) throw new Error("Couldn't unpack the archive (is `tar` installed?).");
    mkdirSync(join(DATA_DIR, "bin"), { recursive: true });
    copyFileSync(join(dir, exe), LOCAL_GITLEAKS);
    if (!win) chmodSync(LOCAL_GITLEAKS, 0o755);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  process.env.YOLONT_GITLEAKS = LOCAL_GITLEAKS;
  return LOCAL_GITLEAKS;
}
