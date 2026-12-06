import { z } from "zod";
import { resolveDiffPosition } from "./git.js";
import type { Rereview } from "./rubric/schema.js";
import type { LlmOutcome } from "./scoring/resolve.js";
import type { Finding } from "./scoring/types.js";

/**
 * Converging re-review (CI only). Each review round's findings are stored, base64 in a hidden
 * HTML comment, in the PR score comment itself, so the stateless CI run can tell on the next
 * push what is new, still open or fixed, skip a re-run on the same commit, and stop after
 * `max_rounds`.
 *
 * The state is read only from the comment the forge client treats as our own (see
 * getOwnPrScoreNote), and parsed with zod since anyone who can edit that comment controls it.
 */

const StoredFindingSchema = z.object({
  category: z.string(),
  severity: z.enum(["minor", "major", "critical"]),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  issue: z.string(),
  origin: z.enum(["introduced", "pre-existing"]),
  firstRound: z.number().int().min(1),
  tier: z.enum(["important", "nit"]).optional(),
});

const ReviewStateSchema = z.object({
  v: z.literal(1),
  round: z.number().int().min(1),
  sha: z.string().min(1),
  findings: z.array(StoredFindingSchema),
  summaries: z.record(z.string()).default({}),
  /** Categories this round didn't review (quick depth): their findings are the last review's. */
  skipped: z.array(z.string()).optional(),
});

export type StoredFinding = z.infer<typeof StoredFindingSchema>;
export type ReviewState = z.infer<typeof ReviewStateSchema>;

// ponytail: 30 findings × short strings keeps the block ~20 KB, well under GitHub's 65,536-char comment limit.
const MAX_STORED = 30;
const STATE_RE = /<!-- yolont-state:v1 ([A-Za-z0-9+/=]+) -->/;
const SEVERITY_RANK = { critical: 0, major: 1, minor: 2 } as const;

export function readState(body: string | null): ReviewState | null {
  const m = body ? STATE_RE.exec(body) : null;
  if (!m) return null;
  try {
    const parsed = ReviewStateSchema.safeParse(JSON.parse(Buffer.from(m[1]!, "base64").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// GitHub rejects comments over 65,536 characters; losing the state is better than losing the review.
const MAX_COMMENT = 60_000;

/**
 * Base64 so LLM-written text can never close the HTML comment (`-->`) early. Drops the least
 * severe findings (stored last) until the comment fits, and the whole state as a last resort.
 */
export function withState(body: string, state: ReviewState | null): string {
  if (!state) return body;
  for (let n = state.findings.length; n >= 0; n--) {
    const out = `${body}\n\n<!-- yolont-state:v1 ${Buffer.from(JSON.stringify({ ...state, findings: state.findings.slice(0, n) })).toString("base64")} -->`;
    if (out.length <= MAX_COMMENT) return out;
  }
  return body;
}

export type Plan =
  | { mode: "full"; round: number; usedLabel: boolean }
  | { mode: "carry"; round: number; reason: "same-commit" | "cap" };

export function planReview(o: { cfg: Rereview; prior: ReviewState | null; headSha: string; labels: string[]; force: boolean }): Plan {
  const usedLabel = o.labels.includes(o.cfg.label);
  const override = o.force || usedLabel;
  const { prior } = o;
  if (prior && !override) {
    if (prior.sha === o.headSha) return { mode: "carry", round: prior.round, reason: "same-commit" };
    if (o.cfg.max_rounds > 0 && prior.round >= o.cfg.max_rounds) return { mode: "carry", round: prior.round, reason: "cap" };
  }
  return { mode: "full", round: (prior?.round ?? 0) + 1, usedLabel };
}

/** "pre-existing" only when the line is an unchanged context line of the PR diff; anything unresolvable counts as introduced. */
export function classifyOrigin(f: Finding, diffText: string): "introduced" | "pre-existing" {
  if (!f.file || !f.line) return "introduced";
  return resolveDiffPosition(diffText, f.file, f.line)?.oldLine !== undefined ? "pre-existing" : "introduced";
}

function words(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[`'"\d]/g, " ").split(/[^\p{L}_]+/u).filter((w) => w.length > 2));
}

export function similar(a: string, b: string): boolean {
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let both = 0;
  for (const w of wa) if (wb.has(w)) both++;
  return both / (wa.size + wb.size - both) >= 0.5;
}

/**
 * Tags a full round's findings (origin, firstRound) against the prior round's, in place.
 * Line numbers are ignored for matching (they drift between pushes): same category, same
 * file and similar wording. The prompt asks the model to keep the wording of a still-present
 * issue, so a match is usually near-exact. A mismatch only mislabels new vs still open —
 * scores never depend on it.
 */
export function tagRound(
  categories: Map<string, { findings: Finding[] }>,
  prior: ReviewState | null,
  round: number,
  diffText: string,
  skipped: Set<string> = new Set(),
  /** Findings verification rejected this round: still in the code, so not "fixed" either. */
  rejected: { category: string; finding: Finding }[] = [],
): { fixed: number } {
  // A category this round didn't review can't tell what got fixed: its findings stay open.
  const unmatched = new Set(prior && prior.round < round ? prior.findings.filter((f) => !skipped.has(f.category)) : []);
  for (const [category, { findings }] of categories) {
    for (const f of findings) {
      f.origin = classifyOrigin(f, diffText);
      const hit = [...unmatched].find((p) => p.category === category && (p.file ?? "") === (f.file ?? "") && similar(p.issue, f.issue));
      if (hit) unmatched.delete(hit);
      f.firstRound = hit?.firstRound ?? round;
    }
  }
  for (const { category, finding } of rejected) {
    const hit = [...unmatched].find((p) => p.category === category && (p.file ?? "") === (finding.file ?? "") && similar(p.issue, finding.issue));
    if (hit) unmatched.delete(hit);
  }
  return { fixed: unmatched.size };
}

export function buildState(
  round: number,
  sha: string,
  categories: Map<string, { findings: Finding[]; summary: string }>,
  carry: { prior: ReviewState | null; skipped: Set<string> } = { prior: null, skipped: new Set() },
): ReviewState {
  const kept = (carry.prior?.findings ?? []).filter((f) => carry.skipped.has(f.category));
  const findings: StoredFinding[] = [...categories].flatMap(([category, c]) =>
    c.findings.map((f) => ({
      category,
      severity: f.severity,
      ...(f.file ? { file: f.file.slice(0, 200) } : {}),
      ...(f.line ? { line: f.line } : {}),
      issue: f.issue.slice(0, 300),
      origin: f.origin ?? "introduced",
      firstRound: f.firstRound ?? round,
      ...(f.tier ? { tier: f.tier } : {}),
    })),
  );
  findings.push(...kept);
  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  const summaries = {
    ...Object.fromEntries([...carry.skipped].flatMap((k) => (carry.prior?.summaries[k] !== undefined ? [[k, carry.prior.summaries[k]!]] : []))),
    ...Object.fromEntries([...categories].map(([k, c]) => [k, c.summary.slice(0, 300)])),
  };
  return { v: 1, round, sha, findings: findings.slice(0, MAX_STORED), summaries, ...(carry.skipped.size ? { skipped: [...carry.skipped] } : {}) };
}

/** The last round's findings as an LLM outcome, for rounds that don't call the LLM. */
export function carriedOutcome(state: ReviewState, categoryNames: string[], why: string): LlmOutcome {
  const skipped = new Set(state.skipped ?? []);
  return {
    status: "ok",
    ...(skipped.size ? { notRequested: skipped } : {}),
    categories: new Map(
      categoryNames.filter((name) => !skipped.has(name)).map((name) => [
        name,
        {
          findings: state.findings
            .filter((f) => f.category === name)
            .map((f) => ({ severity: f.severity, file: f.file, line: f.line, issue: f.issue, origin: f.origin, firstRound: f.firstRound, ...(f.tier ? { tier: f.tier } : {}) })),
          summary: `${state.summaries[name] ?? ""} (${why})`.trim(),
        },
      ]),
    ),
  };
}
