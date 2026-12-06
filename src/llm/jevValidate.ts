import { listDiffFiles, resolveDiffPosition } from "../git.js";
import type { LlmCategoryResult } from "./schema.js";

const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const DEFAULT_MODEL = "jev-latest";
const DEFAULT_NOISE_THRESHOLD = 0.5;

interface JevAnswer {
  noul?: number;
}

interface JevResponse {
  answers: Record<string, JevAnswer>;
}

export interface JevEnv {
  TYPESAFE_API_KEY?: string;
  JEV_MODEL?: string;
  JEV_NOISE_THRESHOLD?: string;
  JEV_DISABLED?: string;
}

// JEV_DISABLED=1 (or true) skips Jev even with a key set — temporary kill switch.
export const jevEnabled = (env: JevEnv): boolean => !!env.TYPESAFE_API_KEY && !/^(1|true)$/i.test(env.JEV_DISABLED ?? "");

/**
 * Cross-checks LLM findings against Jev (typesafe.ai) — a fast, cheap, calibrated
 * classifier — and drops the ones it flags as likely noise/false-positives before they
 * reach scoring/comments. Purely an accuracy layer on top of the LLM review, not a gate:
 * unset TYPESAFE_API_KEY, a transport error, or a malformed response all fail open
 * (findings pass through unfiltered) rather than blocking or zeroing a review the LLM
 * already produced. Failing closed would be wrong here too: dropped findings raise the
 * score, so a Jev outage must never make MRs pass more easily.
 *
 * With a key set, findings naming a file absent from the diff are dropped before Jev is
 * asked — the LLM saw this same diff text, so that location cannot be real.
 */
export async function filterNoiseWithJev(
  categories: LlmCategoryResult[],
  diffText: string,
  env: JevEnv,
  // Same memory string the LLM saw (insights, human corrections, disputed/confirmed
  // findings) so Jev judges findings against what reviewers already accepted/rejected.
  memory?: string,
  // The reviewer's per-run focus (TUI/--focus). Findings on it often hinge on code just
  // outside the diff (callee signatures, DI wiring), which rule 2 alone would reject.
  focus?: string,
): Promise<LlmCategoryResult[]> {
  if (!jevEnabled(env)) return categories;
  const diffFiles = new Set(listDiffFiles(diffText));
  const grounded = groundFindings(categories, diffText);
  if (grounded.every((c) => c.findings.length === 0)) return grounded;

  const questions: Record<string, { type: "noul"; instructions: string }> = {};
  grounded.forEach((c, ci) => {
    c.findings.forEach((f, fi) => {
      const path = f.file && diffPath(f.file, diffFiles);
      const lineOutsideDiff = path && f.line && !resolveDiffPosition(diffText, path, f.line);
      questions[`${ci}_${fi}`] = {
        type: "noul",
        instructions: [
          "Judge this code review finding strictly against the diff. Answer yes only if ALL hold; if unsure, answer no.",
          "1. The diff itself shows the code the finding describes, and the claim about it is factually correct.",
          "2. It is a concrete problem this change introduces or worsens — not speculation (\"might\", \"could\") about code not shown, and not a style preference.",
          "3. The claimed severity fits the actual impact.",
          ...(memory ? ["4. Reviewer memory does not show this kind of finding being rejected."] : []),
          ...(focus
            ? [`The human reviewer asked to focus on: ${focus}. If this finding is about that focus and the diff shows the code it points at (e.g. the call site or injection), do not reject it under rule 2 only because confirming it needs code outside the diff.`]
            : []),
          `Category: ${c.category}`,
          `Severity claimed: ${f.severity}`,
          `File: ${f.file ?? "(unspecified)"}${f.line ? `:${f.line}` : ""}${lineOutsideDiff ? " (this line is NOT part of the diff)" : ""}`,
          `Issue: ${f.issue}`,
          ...(f.suggestion ? [`Suggestion: ${f.suggestion}`] : []),
        ].join("\n"),
      };
    });
  });

  let response: JevResponse;
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.TYPESAFE_API_KEY}` },
      body: JSON.stringify({ model: env.JEV_MODEL ?? DEFAULT_MODEL, state: memory ? `Reviewer memory (past human feedback on findings — weight heavily):\n${memory}\n\n--- DIFF ---\n${diffText}` : diffText, questions }),
    });
    if (!res.ok) throw new Error(`Jev returned ${res.status}: ${await res.text()}`);
    response = (await res.json()) as JevResponse;
    if (!response?.answers || typeof response.answers !== "object") throw new Error("Jev response has no answers");
  } catch (err) {
    console.error(`[yolont] Jev noise filter failed, keeping findings unfiltered: ${(err as Error).message}`);
    return grounded;
  }

  // A garbage threshold becomes NaN, and `x >= NaN` would silently drop every finding.
  const parsed = Number(env.JEV_NOISE_THRESHOLD || NaN);
  const threshold = parsed >= 0 && parsed <= 1 ? parsed : DEFAULT_NOISE_THRESHOLD;

  return grounded.map((c, ci) => ({
    ...c,
    findings: c.findings.filter((_, fi) => {
      // Missing/malformed answer for this key → keep the finding (fail open per-finding).
      const noul = response.answers[`${ci}_${fi}`]?.noul;
      return typeof noul !== "number" || !Number.isFinite(noul) || noul >= threshold;
    }),
  }));
}

/**
 * Drops findings naming a file absent from the diff: the LLM saw this same diff, so that location
 * can't be real. Filter, not map: interactiveReview finds dropped findings by object identity.
 */
export function groundFindings(categories: LlmCategoryResult[], diffText: string): LlmCategoryResult[] {
  const diffFiles = new Set(listDiffFiles(diffText));
  return categories.map((c) => ({ ...c, findings: c.findings.filter((f) => !f.file || diffPath(f.file, diffFiles)) }));
}

/** The finding's path as the diff spells it (LLMs sometimes keep the a/ b/ ./ prefix), or null if not in the diff. */
function diffPath(file: string, diffFiles: Set<string>): string | null {
  if (diffFiles.has(file)) return file;
  const stripped = file.replace(/^(\.\/|[ab]\/)/, "");
  return diffFiles.has(stripped) ? stripped : null;
}
