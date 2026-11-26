import type { LlmReviewResponse } from "./schema.js";

/**
 * Deterministic, no-cost rewrite of LLM prose into plainer, more direct phrasing.
 * Wired into every provider via `createLlmProvider` (see index.ts) so review comments
 * read like a teammate wrote them instead of carrying typical LLM hedging/filler —
 * a second LLM call to "humanize" the text would add latency/cost for the same result,
 * and these phrases are common enough to catch with fixed rules without touching the
 * technical content (file/line/severity are untouched; only issue/suggestion/summary
 * prose is rewritten).
 */

// Phrase-level filler that adds no information — stripped outright, anchored so we don't
// eat similar words mid-sentence.
const FILLER_PHRASES: RegExp[] = [
  /\bit is (?:important|worth) to note that\b,?\s*/gi,
  /\bit'?s worth noting that\b,?\s*/gi,
  /\bit should be noted that\b,?\s*/gi,
  /\bplease note that\b,?\s*/gi,
  /\bkeep in mind that\b,?\s*/gi,
  /\bas (?:previously )?mentioned,?\s*/gi,
  /^overall,\s*/gi,
  /^in summary,\s*/gi,
  /^in conclusion,\s*/gi,
];

// word/phrase -> plainer equivalent. Applied whole-word, case-preserved on the first
// letter so "Utilize" -> "Use" and "utilize" -> "use".
const WORD_SWAPS: [RegExp, string][] = [
  [/\bin order to\b/gi, "to"],
  [/\bdue to the fact that\b/gi, "because"],
  [/\bat this point in time\b/gi, "now"],
  [/\bin the event that\b/gi, "if"],
  [/\ba number of\b/gi, "some"],
  [/\bprior to\b/gi, "before"],
  [/\bsubsequent to\b/gi, "after"],
];

const SUFFIX_SWAPS: [RegExp, Record<string, string>][] = [
  [/\butiliz(e|es|ed|ing)\b/gi, { e: "use", es: "uses", ed: "used", ing: "using" }],
  [/\bleverag(e|es|ed|ing)\b/gi, { e: "use", es: "uses", ed: "used", ing: "using" }],
  [/\bfacilitat(e|es|ed|ing)\b/gi, { e: "help", es: "helps", ed: "helped", ing: "helping" }],
];

function preserveCase(original: string, replacement: string): string {
  if (original[0] && original[0] === original[0].toUpperCase() && original[0] !== original[0].toLowerCase()) {
    return replacement[0]!.toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

export function sanitizeReviewText(text: string): string {
  let result = text;

  for (const phrase of FILLER_PHRASES) {
    result = result.replace(phrase, "");
  }

  for (const [pattern, suffixMap] of SUFFIX_SWAPS) {
    result = result.replace(pattern, (match, suffix: string) => preserveCase(match, suffixMap[suffix.toLowerCase()] ?? match));
  }
  for (const [pattern, replacement] of WORD_SWAPS) {
    result = result.replace(pattern, (match) => preserveCase(match, replacement));
  }

  // Collapse whitespace left behind by stripped phrases, and re-capitalize if a leading
  // phrase strip left a lowercase word starting the sentence.
  result = result.replace(/[ \t]{2,}/g, " ").replace(/^\n+/, "").trim();
  if (result && result[0] === result[0]!.toLowerCase() && result[0] !== result[0]!.toUpperCase()) {
    result = result[0]!.toUpperCase() + result.slice(1);
  }
  return result;
}

export function sanitizeReviewResponse(response: LlmReviewResponse): LlmReviewResponse {
  return {
    zone_verdicts: response.zone_verdicts?.map((v) => ({ ...v, verdict: sanitizeReviewText(v.verdict) })),
    focus_notes: response.focus_notes && sanitizeReviewText(response.focus_notes),
    categories: response.categories.map((c) => ({
      ...c,
      summary: sanitizeReviewText(c.summary),
      findings: c.findings.map((f) => ({
        ...f,
        issue: sanitizeReviewText(f.issue),
        suggestion: f.suggestion ? sanitizeReviewText(f.suggestion) : f.suggestion,
      })),
    })),
  };
}
