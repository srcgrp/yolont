import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import yaml from "js-yaml";
import { z } from "zod";
import { isCiFile } from "./changeType.js";
import { globToRegExp, type ZoneHit } from "./zones/zones.js";

/**
 * Risk tiers (.yolont/policy.yml): how much human review a PR should get, from what it changes,
 * never from who says what about it. Deterministic, no LLM. Yolont recommends; the forge's branch
 * protection enforces. `mode: report` only shows the tier; `mode: steer` also sets how much of the
 * rubric the LLM reviews (quick = only `quick.categories`; the rest are left out of the score).
 */

export const RISK_TIERS = ["low", "medium", "high"] as const;
export type RiskTier = (typeof RISK_TIERS)[number];
const TierEnum = z.enum(RISK_TIERS);
const DepthEnum = z.enum(["quick", "standard", "deep"]);
export type Depth = z.infer<typeof DepthEnum>;
const approvals = (n: number) => z.number().int().min(0).max(5).default(n);

export const PolicySchema = z.object({
  version: z.literal(1).default(1),
  mode: z.enum(["report", "steer"]).default("report"),
  approvals: z.object({ low: approvals(0), medium: approvals(1), high: approvals(2) }).default({}),
  depth_by_tier: z.object({ low: DepthEnum.default("quick"), medium: DepthEnum.default("standard"), high: DepthEnum.default("deep") }).default({}),
  always_high: z.array(z.string().min(1)).default([]),
  trusted_authors: z.array(z.string()).default([]),
  automation_authors: z.array(z.string()).default([]),
  automation_tier: TierEnum.default("medium"),
  /** Quick depth reviews only these LLM categories; [] = no LLM call at all. */
  quick: z.object({ categories: z.array(z.string()).default(["security", "conventions"]) }).default({}),
  /** Deep depth turns finding verification on with at least this many voters (src/llm/verify.ts). */
  deep: z.object({ voters: z.number().int().min(1).max(5).default(2) }).default({}),
});
export type Policy = z.infer<typeof PolicySchema>;

export class PolicyError extends Error {}

/** Missing file = risk tiers off (null). A broken file throws PolicyError. */
export function loadPolicy(path: string | null | undefined): Policy | null {
  if (!path) return null;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  return parsePolicy(raw, path);
}

export function parsePolicy(raw: string, label = "Policy file"): Policy {
  let parsed: unknown;
  try {
    parsed = yaml.load(raw) ?? {};
  } catch (err) {
    throw new PolicyError(`${label} is not valid YAML: ${(err as Error).message}`);
  }
  const result = PolicySchema.safeParse(parsed);
  if (!result.success) throw new PolicyError(`${label} is invalid:\n${result.error.issues.map((i) => `- ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  return result.data;
}

export interface RiskInput {
  files: string[];
  /** added + deleted lines of the reviewed diff. */
  lines: number;
  maxLines: number;
  zoneHits: ZoneHit[];
  /** Unset for a pre-PR prediction: author trust is skipped. */
  author?: string;
  policy: Policy;
}

export interface RiskAssessment {
  tier: RiskTier;
  mode: Policy["mode"];
  /** Steer only: LLM categories this depth left out (unscored, not 0). */
  skipped?: string[];
  depth: Depth;
  requiredApprovals: number;
  reasons: string[];
}

/** Yolont's own config: a PR that edits it could lower its own tier (trusted_authors, always_high, zones). */
const OWN_CONFIG = /(^|\/)\.(yolont|ethos|pr-reviewer)\//;

const rank = (t: RiskTier) => RISK_TIERS.indexOf(t);
const firstFile = (files: string[]) => files[0] + (files.length > 1 ? ` +${files.length - 1}` : "");

export function classifyRisk(input: RiskInput): RiskAssessment {
  const { files, policy } = input;
  let tier: RiskTier = "low";
  const reasons: string[] = [];
  const raise = (to: RiskTier, why: string) => {
    if (rank(to) > rank(tier)) tier = to;
    reasons.push(why);
  };

  for (const hit of input.zoneHits) {
    if (hit.zone.level === "red") raise("high", `red zone '${hit.zone.id}' (${firstFile(hit.files)})`);
    else if (hit.zone.level === "amber") raise("medium", `amber zone '${hit.zone.id}' (${firstFile(hit.files)})`);
  }
  for (const glob of policy.always_high) {
    const re = globToRegExp(glob);
    const hit = files.filter((f) => re.test(f));
    if (hit.length) raise("high", `always-high path '${glob}' (${firstFile(hit)})`);
  }
  const own = files.filter((f) => OWN_CONFIG.test(f));
  if (own.length) raise("high", `changes Yolont's own config (${firstFile(own)})`);
  const ci = files.filter(isCiFile);
  if (ci.length) raise("medium", `CI / build file changed (${firstFile(ci)})`);

  if (input.lines > input.maxLines) {
    const steps = input.lines > 2 * input.maxLines ? 2 : 1;
    const to = RISK_TIERS[Math.min(2, rank(tier) + steps)]!;
    raise(to, `diff ${input.lines} lines > ${steps === 2 ? `2 × ${input.maxLines}` : input.maxLines}`);
  }

  if (input.author !== undefined) {
    const who = input.author.toLowerCase();
    const has = (list: string[]) => list.some((a) => a.toLowerCase() === who);
    if (has(policy.automation_authors)) {
      if (rank(policy.automation_tier) > rank(tier)) raise(policy.automation_tier, `automation author ${input.author}`);
    } else if (tier === "low" && !has(policy.trusted_authors)) {
      raise("medium", `author ${input.author || "unknown"} not in trusted_authors`);
    }
  }

  return { tier, mode: policy.mode, depth: policy.depth_by_tier[tier], requiredApprovals: policy.approvals[tier], reasons };
}

const POLICY_FILE = /(^|\/)\.(yolont|ethos)\/policy\.yml$/;

/**
 * The tier for a diff, or null when tiers are off (no policy). Classifies the old paths too, so a
 * rename out of a red zone or out of .yolont/ still counts. A PR that touches the policy file at
 * all (edits, deletes or moves it) is judged by the defaults, never by its own version: otherwise
 * it could set its own approvals to 0 or its own review to "no LLM call".
 */
export function assessRisk(policy: Policy | null, diffText: string, input: Omit<RiskInput, "policy">): RiskAssessment | null {
  const oldPaths = [...diffText.matchAll(/^diff --git a\/(.+?) b\//gm)].map((m) => m[1]!);
  const files = [...new Set([...input.files, ...oldPaths])];
  const p = files.some((f) => POLICY_FILE.test(f)) ? PolicySchema.parse({}) : policy;
  return p && classifyRisk({ ...input, files, policy: p });
}

/**
 * Which of the rubric's LLM categories this review sends to the LLM. Only steer + quick narrows it;
 * standard and deep review everything (deep gets more once verification lands). A quick category
 * the rubric doesn't have throws: a policy typo must not silently shrink the review.
 */
export function categoriesForDepth(policy: Policy, risk: RiskAssessment, llmCategories: string[]): { review: string[]; skipped: string[] } {
  // risk.mode, not policy.mode: the policy actually applied (assessRisk may have replaced the PR's own).
  if (risk.mode !== "steer" || risk.depth !== "quick") return { review: llmCategories, skipped: [] };
  const unknown = policy.quick.categories.filter((c) => !llmCategories.includes(c));
  if (unknown.length) throw new PolicyError(`policy.yml quick.categories: ${unknown.join(", ")} isn't an LLM category in the rubric (${llmCategories.join(", ") || "none"}). Reviewing everything.`);
  const keep = new Set(policy.quick.categories);
  return { review: llmCategories.filter((c) => keep.has(c)), skipped: llmCategories.filter((c) => !keep.has(c)) };
}

/** Steer + deep: the minimum verification voters; 0 = no change. risk.mode is the policy actually applied. */
export function deepVoters(policy: Policy | null, risk: RiskAssessment | undefined): number {
  return policy && risk?.mode === "steer" && risk.depth === "deep" ? policy.deep.voters : 0;
}

/**
 * The categories to send to the LLM, and the rest as `notRequested` for scoring (src/scoring/resolve.ts).
 * Records what was left out on `risk.skipped` for the comment. Throws PolicyError like categoriesForDepth.
 */
export function narrowForDepth<T extends { name: string }>(policy: Policy | null, risk: RiskAssessment | undefined, categories: T[]): { categories: T[]; notRequested?: Set<string> } {
  if (!policy || !risk) return { categories };
  const { skipped } = categoriesForDepth(policy, risk, categories.map((c) => c.name));
  if (!skipped.length) return { categories };
  risk.skipped = skipped;
  return { categories: categories.filter((c) => !skipped.includes(c.name)), notRequested: new Set(skipped) };
}

/**
 * CI outputs: GitHub step outputs ($GITHUB_OUTPUT), and a dotenv file for GitLab
 * (YOLONT_OUTPUT_FILE, read by `artifacts: reports: dotenv`). Failure only warns.
 */
export function writeRiskOutputs(risk: RiskAssessment, env: NodeJS.ProcessEnv): void {
  try {
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `risk-tier=${risk.tier}\nreview-depth=${risk.depth}\nrequired-approvals=${risk.requiredApprovals}\n`);
    if (env.YOLONT_OUTPUT_FILE) writeFileSync(env.YOLONT_OUTPUT_FILE, `YOLONT_RISK_TIER=${risk.tier}\nYOLONT_REVIEW_DEPTH=${risk.depth}\nYOLONT_REQUIRED_APPROVALS=${risk.requiredApprovals}\n`);
  } catch (err) {
    console.warn(`[yolont] Could not write the risk outputs: ${(err as Error).message}`);
  }
}

/** The comment's risk section. `escape`: the comment's HTML escaper. */
export function renderRisk(risk: RiskAssessment, escape: (s: string) => string = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")): string[] {
  const emoji = { low: "🟢", medium: "🟡", high: "🔴" }[risk.tier];
  const humans = risk.requiredApprovals === 0 ? "no human approval needed once checks pass" : `recommend ${risk.requiredApprovals} human approval${risk.requiredApprovals > 1 ? "s" : ""}`;
  const depth =
    risk.mode === "steer"
      ? `depth **${risk.depth}**${risk.skipped?.length ? ` (not reviewed: ${risk.skipped.map(escape).join(", ")})` : ""}`
      : `suggested depth ${risk.depth}`;
  const lines = ["", `**Risk:** ${emoji} ${risk.tier.toUpperCase()} · ${humans} · ${depth}`];
  if (risk.reasons.length) {
    lines.push("", "<details><summary>Why this tier</summary>", "");
    for (const r of risk.reasons) lines.push(`- ${escape(r)}`);
    lines.push("", "</details>");
  }
  lines.push("", "_From `.yolont/policy.yml`. Yolont recommends; branch protection enforces._");
  return lines;
}

export const DEFAULT_ALWAYS_HIGH = [".github/workflows/**", ".gitlab-ci.yml", "**/migrations/**", "**/billing/**"];

/** A commented policy.yml (the wizard writes it; parsePolicy reads it back). */
export function renderPolicyYaml(p: Pick<Policy, "mode" | "trusted_authors" | "always_high" | "approvals" | "quick">): string {
  const list = (xs: string[]) => (xs.length ? "\n" + xs.map((x) => `  - ${JSON.stringify(x)}`).join("\n") : " []");
  return `# Yolont risk tiers: how many humans a PR should get, from what it changes (docs/GUIDE.md "Risk tiers").
# Yolont only recommends; branch protection enforces. Delete this file to turn risk tiers off.
version: 1
# report: show the tier only. steer: low-risk PRs also get a quick review (only quick.categories).
mode: ${p.mode}
quick:
  categories:${list(p.quick.categories)}   # [] = no LLM call for quick PRs
# Recommended human approvals per tier.
approvals: { low: ${p.approvals.low}, medium: ${p.approvals.medium}, high: ${p.approvals.high} }
# Any changed file matching these (zones glob syntax) makes the PR high risk.
always_high:${list(p.always_high)}
# Only these authors can get the low tier; everyone else starts at medium.
trusted_authors:${list(p.trusted_authors)}
# Bots, e.g. "dependabot[bot]": at least automation_tier, no trust check.
automation_authors: []
automation_tier: medium
`;
}
