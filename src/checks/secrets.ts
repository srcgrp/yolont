import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface SecretFinding {
  ruleId: string;
  file: string;
  line: number;
  description: string;
}

export interface SecretsScanResult {
  score: number;
  findings: SecretFinding[];
  /** true when gitleaks itself could not run (missing binary, crash, ...) — distinct from a real hit. */
  scannerFailed: boolean;
  scannerError?: string;
}

interface GitleaksReportEntry {
  RuleID?: string;
  File?: string;
  StartLine?: number;
  Description?: string;
}

/**
 * gitleaks scans the diff as one file, so its line is a line of the patch. Maps it back to the
 * changed file and its new-file line (old-file line for a removed line), so people can find it.
 */
export function locateInDiff(diffText: string, patchLine: number): { file: string; line: number } {
  let file = "(diff)";
  let oldLine = 0;
  let newLine = 0;
  const lines = diffText.split("\n");
  for (let i = 0; i < Math.min(patchLine, lines.length); i++) {
    const l = lines[i]!;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
    const isLast = i === patchLine - 1;
    if (l.startsWith("diff --git ")) file = l.replace(/^diff --git a\/.* b\//, "");
    else if (l.startsWith("+++ ") && l !== "+++ /dev/null") file = l.slice(4).replace(/^b\//, "");
    else if (hunk) [oldLine, newLine] = [Number(hunk[1]), Number(hunk[2])];
    else if (l.startsWith("-") && !l.startsWith("--- ")) {
      if (isLast) return { file, line: oldLine };
      oldLine++;
    } else if (l.startsWith("+") || l.startsWith(" ")) {
      if (isLast) return { file, line: newLine };
      newLine++;
      if (l.startsWith(" ")) oldLine++;
    }
  }
  return { file, line: 0 };
}

/** Runs gitleaks against the raw diff text. Never throws — a scan failure fails closed (treated as a hit). */
export async function scanDiffForSecrets(diffText: string): Promise<SecretsScanResult> {
  const dir = await mkdtemp(join(tmpdir(), "yolont-gitleaks-"));
  const sourceFile = join(dir, "diff.patch");
  const reportFile = join(dir, "report.json");

  try {
    await writeFile(sourceFile, diffText, "utf8");
    // YOLONT_GITLEAKS: a binary the local CLI downloaded (see local/setup/gitleaks.ts); else PATH.
    await execFileAsync(process.env.YOLONT_GITLEAKS || "gitleaks", [
      "detect",
      "--no-git",
      "--source",
      sourceFile,
      "--report-format",
      "json",
      "--report-path",
      reportFile,
      "--exit-code",
      "0",
      "--redact",
    ]);

    const raw = await readFile(reportFile, "utf8").catch(() => "[]");
    const entries: GitleaksReportEntry[] = raw.trim().length > 0 ? JSON.parse(raw) : [];
    const findings: SecretFinding[] = entries.map((e) => ({
      ruleId: e.RuleID ?? "unknown-rule",
      ...locateInDiff(diffText, e.StartLine ?? 0),
      description: e.Description ?? "Potential secret detected",
    }));

    return { score: findings.length === 0 ? 100 : 0, findings, scannerFailed: false };
  } catch (err) {
    // fail closed: if the scanner itself couldn't run, block the LLM call same as a real hit,
    // but keep it distinguishable so the comment doesn't tell a dev to "rotate" a secret that
    // was never actually found.
    return {
      score: 0,
      findings: [],
      scannerFailed: true,
      scannerError: (err as Error).message,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
