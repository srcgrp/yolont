import { PR_SCORE_MARKER, type ForgeType } from "../forge/types.js";
import { renderRisk, type RiskAssessment } from "../risk.js";
import type { HistoryTrend } from "../history/summarize.js";
import type { AuthorHistoryRecord } from "../history/types.js";
import type { Finding, ScoredCategory } from "../scoring/types.js";
import { renderZonesMermaid, type ZoneReport } from "../zones/zones.js";

export interface RenderInput {
  finalScore: number;
  pass: boolean;
  gate: boolean;
  threshold: number;
  truncatedDiff: boolean;
  omittedFiles?: string[];
  categories: ScoredCategory[];
  projectWebUrl: string;
  /** File-link shape: GitLab `/-/blob/`, GitHub `/blob/`. Default gitlab. */
  forge?: ForgeType;
  sha: string;
  trend: HistoryTrend;
  record: AuthorHistoryRecord;
  zones?: ZoneReport;
  /** "Refactor (title prefix "refactor:")" */
  changeType?: string;
  /** Risk tier from .yolont/policy.yml (src/risk.ts). Unset = no policy file. */
  risk?: RiskAssessment;
  /** Verification (src/llm/verify.ts). Unset = off. */
  verification?: { dropped: number; unavailable?: string; nitHandling: "keep" | "collapse" | "drop"; nitFactor: number };
  /** Re-review across pushes (src/rereview.ts). Unset = disabled, comment as before. */
  rereview?: {
    round: number;
    maxRounds: number;
    /** Set when this run carried the last round's findings instead of calling the LLM. */
    carried?: "same-commit" | "cap";
    label: string;
    fixed: number;
    preexistingFactor: number;
  };
}

const LEVEL_EMOJI = { red: "🔴", amber: "🟡", green: "🟢" } as const;

const SEVERITY_RANK: Record<Finding["severity"], number> = { critical: 0, major: 1, minor: 2 };
const MAX_FINDINGS = 5;

export function renderComment(input: RenderInput): string {
  const headerEmoji = input.finalScore >= input.threshold ? "🟢" : input.finalScore >= input.threshold - 15 ? "🟡" : "🔴";
  const badge = input.gate ? (input.pass ? "PASS" : "FAIL") : "INFORMATIONAL";

  const lines: string[] = [];
  lines.push(PR_SCORE_MARKER);
  lines.push(`## ${headerEmoji} PR Score: ${input.finalScore} / 100`);
  lines.push("");
  lines.push(`**Status:** ${badge} (threshold ${input.threshold}${input.gate ? "" : " — not gating this pipeline"})`);
  if (input.changeType) lines.push("", `**Type:** ${escapeHtml(input.changeType)}`);
  if (input.risk) lines.push(...renderRisk(input.risk, escapeHtml));
  if (input.rereview) lines.push(...renderRereviewHeader(input.rereview, input.categories));
  if (input.truncatedDiff) {
    lines.push("");
    lines.push("_Diff truncated to fit the configured size limit — review is based on the truncated content._");
  }
  if (input.verification) {
    const v = input.verification;
    if (v.unavailable) lines.push("", `_Findings not verified: ${escapeHtml(v.unavailable)}. All are counted._`);
    else if (v.dropped > 0) lines.push("", `_${v.dropped} finding(s) dropped by verification._`);
  }
  if (input.omittedFiles && input.omittedFiles.length > 0) {
    lines.push("");
    lines.push(`_${input.omittedFiles.length} generated/vendored file(s) omitted from review: ${input.omittedFiles.join(", ")}._`);
  }
  lines.push("");

  lines.push("| Category | Score | Weight | Status |");
  lines.push("|---|---|---|---|");
  for (const c of input.categories) {
    const status = !c.available ? "excluded (no data)" : c.score >= 70 ? "ok" : "needs work";
    lines.push(`| ${c.name} | ${c.score}/100 | ${Math.round(c.effectiveWeight)}% | ${status} |`);
  }
  lines.push("");

  // Each category's `note` carries the LLM's own narrative summary (pros as well as
  // cons — e.g. "Mostly compliant; one naming violation") for llm/hybrid categories, or
  // the deterministic check's own explanation otherwise. Without this, a well-scoring
  // category (nothing in "Top findings" below, which only lists negatives) shows up as
  // a bare number with no stated reason why.
  const categoryNotes = input.categories.filter((c) => c.note);
  if (categoryNotes.length > 0) {
    lines.push("### Category notes");
    for (const c of categoryNotes) {
      lines.push(`- **${c.name}**: ${escapeHtml(c.note!)}`);
    }
    lines.push("");
  }

  const tagged = input.categories.flatMap((c) => c.findings.map((f) => ({ ...f, category: c.name })));
  const collapseNits = input.verification?.nitHandling === "collapse";
  const isNit = (f: (typeof tagged)[number]) => collapseNits && f.tier === "nit" && f.origin !== "pre-existing";
  const allFindings = tagged
    .filter((f) => f.origin !== "pre-existing" && !isNit(f))
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
    .slice(0, MAX_FINDINGS);
  const preexisting = tagged.filter((f) => f.origin === "pre-existing");
  const nits = tagged.filter(isNit);
  const round = input.rereview?.round ?? 0;
  const renderFinding = (f: (typeof tagged)[number]) => {
    const location = f.file ? ` (${linkToFile(input.projectWebUrl, input.forge ?? "gitlab", input.sha, f.file, f.line)})` : "";
    const suggestion = f.suggestion ? ` — _${escapeHtml(f.suggestion)}_` : "";
    const open = f.firstRound && f.firstRound < round ? ` _(still open since round ${f.firstRound})_` : "";
    const tier = f.tier === "nit" && !collapseNits ? " · nit" : "";
    const disputed = f.verification?.verdict === "disputed" ? " _(disputed by verification; kept because it's critical)_" : "";
    return `- **[${f.severity}/${f.category}${tier}]** ${escapeHtml(f.issue)}${location}${suggestion}${open}${disputed}`;
  };

  if (allFindings.length > 0) {
    lines.push("### Top findings");
    for (const f of allFindings) lines.push(renderFinding(f));
    lines.push("");
  }

  if (nits.length > 0) {
    const factor = input.verification?.nitFactor ?? 1;
    lines.push(`<details><summary>Nits (${nits.length}, ${factor === 0 ? "not penalized" : `penalized ×${factor}`})</summary>`, "");
    for (const f of nits.slice(0, 10)) lines.push(renderFinding(f));
    lines.push("", "</details>", "");
  }

  if (preexisting.length > 0) {
    const factor = input.rereview?.preexistingFactor ?? 1;
    const how = factor === 0 ? "not penalized" : `penalized ×${factor}`;
    lines.push(`<details><summary>Pre-existing code (${preexisting.length}, ${how})</summary>`, "");
    lines.push("_On lines this PR didn't change: worth knowing, not the author's doing._", "");
    for (const f of preexisting.slice(0, 10)) lines.push(renderFinding(f));
    lines.push("", "</details>", "");
  }

  if (input.zones && input.zones.hits.length > 0) {
    lines.push(...renderZonesSection(input.zones));
  }

  if (input.trend.recentScores.length > 0) {
    const trendLine = input.trend.weakestCategory
      ? `Last ${input.trend.recentScores.length} score(s): ${input.trend.recentScores.join(", ")}. Recurring weak category: **${input.trend.weakestCategory.name}** (avg ${input.trend.weakestCategory.avgScore}/100).`
      : `Last ${input.trend.recentScores.length} score(s): ${input.trend.recentScores.join(", ")}.`;
    lines.push(`### Author trend\n${trendLine}`);
    lines.push("");
  }

  lines.push("<details><summary>Raw JSON</summary>");
  lines.push("");
  // Wrapped in our own HTML-comment markers, not just a ```json fence: a finding's `issue`
  // text can itself contain a stray code fence (e.g. quoting JSON), and history rebuild
  // (history/rebuild.ts) must find *this* block, not a fence that happens to appear earlier
  // in the Top findings section above. An LLM reproducing our exact marker text is not
  // a realistic collision; a bare ``` is.
  lines.push(JSON_DATA_START);
  lines.push("```json");
  lines.push(JSON.stringify(input.record, null, 2));
  lines.push("```");
  lines.push(JSON_DATA_END);
  lines.push("");
  lines.push("</details>");

  return lines.join("\n");
}

function renderRereviewHeader(r: NonNullable<RenderInput["rereview"]>, categories: ScoredCategory[]): string[] {
  const all = categories.flatMap((c) => c.findings);
  const fresh = all.filter((f) => f.origin !== "pre-existing" && (f.firstRound ?? r.round) >= r.round).length;
  const open = all.filter((f) => f.origin !== "pre-existing" && (f.firstRound ?? r.round) < r.round).length;
  const pre = all.filter((f) => f.origin === "pre-existing").length;
  const out: string[] = [];
  if (r.carried === "cap") {
    out.push(
      "",
      `> ⏸ **Round cap reached (${r.round}/${r.maxRounds}).** Yolont stopped re-reviewing automatically. ` +
        `The score below carries ${open + fresh} finding(s) from the last review. Step back and reconsider the approach rather than patching line by line. ` +
        `To allow one more review, add the \`${escapeHtml(r.label)}\` label and re-run the Yolont job (or push).`,
    );
  } else if (r.carried === "same-commit") {
    out.push("", "_Same commit as the last review: no new LLM review, findings carried over._");
  }
  if (r.round > 1 || r.maxRounds > 0 || pre > 0) {
    const roundText = r.maxRounds > 0 ? `Round ${r.round} of ${r.maxRounds}` : `Round ${r.round}`;
    const counts = r.carried ? [] : [`${fresh} new`, ...(r.round > 1 ? [`${open} still open`, `${r.fixed} fixed`] : [])];
    out.push("", [`**${roundText}**`, ...counts, ...(pre > 0 ? [`${pre} pre-existing`] : [])].join(" · "));
  }
  return out;
}

/** Informational only — zone verdicts never feed the score. */
function renderZonesSection(report: ZoneReport): string[] {
  const lines = ["### Zones", "", renderZonesMermaid(report.zones, report.hits), ""];
  for (const { zone, files, viaImport } of report.hits) {
    const verdict = report.verdicts.find((v) => v.zone_id === zone.id);
    const verdictText = verdict ? ` — impact **${verdict.impact}**: ${escapeHtml(verdict.verdict)}` : "";
    lines.push(`- ${LEVEL_EMOJI[zone.level]} **${zone.id}** (${zone.level})${verdictText}`);
    lines.push(`  <sub>${files.map((f) => `\`${escapeHtml(f)}\`${viaImport?.includes(f) ? " (imported by this zone)" : ""}`).join(", ")}</sub>`);
  }
  lines.push("");
  return lines;
}

export const JSON_DATA_START = "<!-- pr-score-json:start -->";
export const JSON_DATA_END = "<!-- pr-score-json:end -->";

export function renderSkippedComment(reason: string): string {
  return `${PR_SCORE_MARKER}\n## ⚪ Yolont skipped\n\n${reason}`;
}

export function renderFastFailComment(reason: string): string {
  return `${PR_SCORE_MARKER}\n## 🔴 Yolont: build broken\n\n${reason}\n\nLLM review skipped to save cost — fix the build first.`;
}

export function renderSecretsBlockedComment(findings: SecretFindingSummary[]): string {
  // File/line/rule only — never the secret value itself (gitleaks already runs with
  // --redact). Without at least this much, a dev has to re-run gitleaks locally just to
  // find what tripped the scan.
  const list = findings.map((f) => `- \`${f.ruleId}\` in ${f.file}${f.line ? `:${f.line}` : ""}`).join("\n");
  return (
    `${PR_SCORE_MARKER}\n## 🔴 Yolont: secrets detected\n\n` +
    `${findings.length} potential secret(s) found in this diff. The diff was never sent to the LLM.\n\n` +
    `${list}\n\n` +
    `This is a hard failure independent of the rubric's \`gate\` setting — remove the secret(s) and rotate them, then push again.`
  );
}

export interface SecretFindingSummary {
  ruleId: string;
  file: string;
  line: number;
}

export function renderErrorComment(context: string, message: string): string {
  return (
    `${PR_SCORE_MARKER}\n## ⚪ Yolont: error (${context})\n\n` +
    `${message}\n\nThis is a tooling failure, not a review — never treat this as a silent pass or fail on its own.`
  );
}

export function renderSecretsScanFailedComment(errorMessage: string): string {
  return (
    `${PR_SCORE_MARKER}\n## 🔴 Yolont: secret scan could not run\n\n` +
    `gitleaks failed to run (\`${errorMessage}\`) — this is a tooling problem, **not** a confirmed secret. ` +
    `The diff was not sent to the LLM out of caution. Check the Yolont image/runner setup and retry.`
  );
}

function linkToFile(projectWebUrl: string, forge: ForgeType, sha: string, file: string, line?: number): string {
  const url = `${projectWebUrl.replace(/\/$/, "")}/${forge === "github" ? "blob" : "-/blob"}/${sha}/${encodeURI(file)}`;
  const label = escapeHtml(file);
  return line ? `[${label}:${line}](${url}#L${line})` : `[${label}](${url})`;
}

/**
 * Every string here (issue/suggestion/note/file) ultimately comes from the LLM's
 * response, not our own code — the model can put anything in a free-text field,
 * including HTML. Rendering it unescaped into a comment GitLab renders as
 * markdown+HTML (we deliberately use raw <details>/<summary> ourselves) is a real
 * injection surface: a crafted diff could coax the model into emitting arbitrary
 * markup. Observed in practice (not hypothetical) as a stray literal
 * `</summary></item>` fragment leaking out of a model's category summary and
 * corrupting the rendered comment's structure.
 */
function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
