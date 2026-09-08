import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DiffResult {
  text: string;
  truncated: boolean;
}

export class DiffError extends Error {}

/** Cheap check so callers can skip straight to the GitLab-API diff fallback when there's no local checkout at all. */
export async function isInsideGitWorkTree(): Promise<boolean> {
  try {
    await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Full local `git diff` — not the GitLab diff API, which truncates per-file
 * independent of our own size limit.
 *
 * Prefers `CI_MERGE_REQUEST_DIFF_BASE_SHA` (GitLab's own merge-base for this
 * MR) diffed directly against HEAD: fetching that one specific commit avoids
 * depending on a branch ref existing locally or a depth guess containing the
 * actual merge base. Falls back to a three-dot diff against a freshly
 * fetched target branch if the base SHA is unavailable (older GitLab) or the
 * server rejects fetching by bare SHA.
 */
export async function getMrDiff(opts: { targetBranch: string; baseSha?: string }, maxBytes: number): Promise<DiffResult> {
  let stdout: string;

  if (opts.baseSha) {
    try {
      await execFileAsync("git", ["fetch", "--depth", "1", "origin", opts.baseSha]);
      stdout = (await execFileAsync("git", ["diff", opts.baseSha, "HEAD"], { maxBuffer: 1024 * 1024 * 50 })).stdout;
      return truncateDiff(stdout, maxBytes);
    } catch {
      // fall through to the target-branch fallback below
    }
  }

  try {
    await execFileAsync("git", ["fetch", "--depth", "50", "origin", opts.targetBranch]);
    stdout = (
      await execFileAsync("git", ["diff", `origin/${opts.targetBranch}...HEAD`], { maxBuffer: 1024 * 1024 * 50 })
    ).stdout;
    return truncateDiff(stdout, maxBytes);
  } catch (err) {
    throw new DiffError(`Could not compute the MR diff (tried base SHA and target branch fallback): ${(err as Error).message}`);
  }
}

export function truncateDiff(text: string, maxBytes: number): DiffResult {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  return { text: Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8"), truncated: true };
}
