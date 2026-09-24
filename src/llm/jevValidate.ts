import type { LlmCategoryResult } from "./schema.js";

const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const DEFAULT_MODEL = "jev-latest";
const DEFAULT_NOISE_THRESHOLD = 0.4;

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
}

/**
 * Cross-checks LLM findings against Jev (typesafe.ai) — a fast, cheap, calibrated
 * classifier — and drops the ones it flags as likely noise/false-positives before they
 * reach scoring/comments. Purely an accuracy layer on top of the LLM review, not a gate:
 * unset TYPESAFE_API_KEY, a transport error, or a malformed response all fail open
 * (findings pass through unfiltered) rather than blocking or zeroing a review the LLM
 * already produced.
 */
export async function filterNoiseWithJev(
  categories: LlmCategoryResult[],
  diffText: string,
  env: JevEnv,
  // Same memory string the LLM saw (insights, human corrections, disputed/confirmed
  // findings) so Jev judges findings against what reviewers already accepted/rejected.
  memory?: string,
): Promise<LlmCategoryResult[]> {
  if (!env.TYPESAFE_API_KEY) return categories;
  if (categories.every((c) => c.findings.length === 0)) return categories;

  const questions: Record<string, { type: "noul"; instructions: string }> = {};
  categories.forEach((c, ci) => {
    c.findings.forEach((f, fi) => {
      questions[`${ci}_${fi}`] = {
        type: "noul",
        instructions: `Given the diff, is this a genuine, actionable code issue — consistent with the reviewer memory, not noise, a false positive, or a nitpick about something already fine?\nSeverity claimed: ${f.severity}\nFile: ${f.file ?? "(unspecified)"}${f.line ? `:${f.line}` : ""}\nIssue: ${f.issue}`,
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
  } catch (err) {
    console.error(`[pr-score] Jev noise filter failed, keeping all findings unfiltered: ${(err as Error).message}`);
    return categories;
  }

  const threshold = env.JEV_NOISE_THRESHOLD ? Number(env.JEV_NOISE_THRESHOLD) : DEFAULT_NOISE_THRESHOLD;

  return categories.map((c, ci) => ({
    ...c,
    findings: c.findings.filter((_, fi) => {
      // Missing/malformed answer for this key → keep the finding (fail open per-finding).
      const noul = response.answers[`${ci}_${fi}`]?.noul;
      return noul === undefined || noul >= threshold;
    }),
  }));
}
