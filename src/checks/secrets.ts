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

/** Runs gitleaks against the raw diff text. Never throws — a scan failure fails closed (treated as a hit). */
export async function scanDiffForSecrets(diffText: string): Promise<SecretsScanResult> {
  const dir = await mkdtemp(join(tmpdir(), "pr-score-gitleaks-"));
  const sourceFile = join(dir, "diff.patch");
  const reportFile = join(dir, "report.json");

  try {
    await writeFile(sourceFile, diffText, "utf8");
    await execFileAsync("gitleaks", [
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
      file: e.File ?? sourceFile,
      line: e.StartLine ?? 0,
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
