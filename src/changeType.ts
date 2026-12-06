import { z } from "zod";

/**
 * What kind of change a PR is. Two modes (config `changeType`, env ETHOS_CHANGE_TYPE in CI):
 * - "label": the review call also names the type; shown, saved, filterable. Review unchanged.
 * - "steer": the type is settled first (free hints, else one small LLM call; the TUI lets you
 *   change it), then the review gets that type's checks.
 */
export const CHANGE_TYPES = ["feature", "bugfix", "refactor", "performance", "tests", "docs", "chore", "ci", "revert", "mixed"] as const;
export const ChangeTypeSchema = z.enum(CHANGE_TYPES);
export type ChangeType = z.infer<typeof ChangeTypeSchema>;
export type ChangeTypeMode = "off" | "label" | "steer";

export const CHANGE_TYPE_LABELS: Record<ChangeType, string> = {
  feature: "Feature",
  bugfix: "Bug fix",
  refactor: "Refactor",
  performance: "Performance",
  tests: "Tests only",
  docs: "Docs",
  chore: "Chore / dependencies",
  ci: "CI / build / config",
  revert: "Revert",
  mixed: "Mixed",
};

export interface ChangeTypeGuess {
  type: ChangeType;
  reason: string;
  /** Where it came from: the title/branch/labels (free) or the LLM. */
  from: "hint" | "llm";
}

// Conventional-commit prefixes and common branch/label words.
const WORDS: [RegExp, ChangeType][] = [
  [/^(feat|feature|enhancement)$/, "feature"],
  [/^(fix|bugfix|hotfix|bug)$/, "bugfix"],
  [/^refactor(ing)?$/, "refactor"],
  [/^(perf|performance)$/, "performance"],
  [/^tests?$/, "tests"],
  [/^(docs?|documentation)$/, "docs"],
  [/^(chore|deps|dependencies|dependabot|renovate)$/, "chore"],
  [/^(ci|build)$/, "ci"],
  [/^revert$/, "revert"],
];
const typeOfWord = (w: string) => WORDS.find(([re]) => re.test(w.toLowerCase()))?.[1];

/** Free hints, no LLM: `fix(api): …` titles, `feat/…` branches, `type::bug` / `bug` labels. */
export function hintFromMr(mr: { title: string; sourceBranch?: string; labels?: string[] }): ChangeTypeGuess | null {
  if (/^revert\b/i.test(mr.title)) return { type: "revert", reason: "title starts with Revert", from: "hint" };
  const m = mr.title.match(/^(?:draft:\s*)?([a-z]+)(?:\(([^)]*)\))?!?:/i);
  const prefix = m?.[1];
  // `build(deps):` / `chore(deps):` are dependency bumps whatever the word.
  const byTitle = m?.[2]?.toLowerCase() === "deps" ? "chore" : prefix && typeOfWord(prefix);
  if (byTitle) return { type: byTitle, reason: `title prefix "${prefix}:"`, from: "hint" };
  const branch = mr.sourceBranch?.split("/")[0];
  const byBranch = branch && mr.sourceBranch!.includes("/") ? typeOfWord(branch) : undefined;
  if (byBranch) return { type: byBranch, reason: `branch ${mr.sourceBranch}`, from: "hint" };
  for (const label of mr.labels ?? []) {
    const t = typeOfWord(label.replace(/^type::?\s*/i, ""));
    if (t) return { type: t, reason: `label "${label}"`, from: "hint" };
  }
  return null;
}

/** Steer mode only: one small call on the title, file list and the diff's start. */
export async function classifyChange(complete: (prompt: string) => Promise<string>, mr: { title: string; description?: string }, diff: string, files: string[]): Promise<ChangeTypeGuess> {
  const prompt = `Classify this merge request as exactly one of: ${CHANGE_TYPES.join(", ")}.
"mixed" only when it clearly does two unrelated kinds of work. Answer with JSON only: {"type": "...", "reason": "one short sentence"}.

Title: ${mr.title}
Description: ${(mr.description ?? "").slice(0, 1500)}
Changed files (${files.length}): ${files.slice(0, 80).join(", ")}

Diff (start):
${diff.slice(0, 6000)}`;
  const raw = await complete(prompt);
  const json = raw.match(/\{[\s\S]*\}/)?.[0];
  const parsed = z.object({ type: ChangeTypeSchema, reason: z.string() }).safeParse(json ? JSON.parse(json) : null);
  if (!parsed.success) throw new Error(`couldn't read a change type from: ${raw.slice(0, 200)}`);
  return { ...parsed.data, from: "llm" };
}

// The types whose checks are lighter. The author controls the title, branch, labels and
// description, so they only count when every changed file fits: a "docs:" PR that edits
// src/payment.ts must not get a docs-only review (that would be a way around the gate).
const LIGHTER: Partial<Record<ChangeType, RegExp>> = {
  docs: /(\.(md|mdx|rst|adoc|txt)$|(^|\/)docs?\/)/i,
  tests: /((^|\/)(tests?|__tests__|specs?)\/|\.(test|spec)\.[a-z0-9]+$|_test\.(go|py)$)/i,
  chore: /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|go\.(mod|sum)|Cargo\.(toml|lock)|requirements[^/]*\.txt|poetry\.lock|pyproject\.toml|Gemfile(\.lock)?|composer\.(json|lock)|\.npmrc|\.nvmrc|renovate\.json|\.github\/dependabot\.ya?ml)$/i,
  ci: /((^|\/)\.github\/workflows\/|(^|\/)\.gitlab-ci|(^|\/)\.circleci\/|(^|\/)Dockerfile|(^|\/)docker-compose|(^|\/)Jenkinsfile|(^|\/)Makefile$|(^|\/)\.dockerignore$)/i,
};
/** A CI / build file: a change to it can alter what the pipeline checks. */
export const isCiFile = (f: string) => LIGHTER.ci!.test(f);
export const fitsFiles = (type: ChangeType, files: string[]) => !LIGHTER[type] || (files.length > 0 && files.every((f) => LIGHTER[type]!.test(f)));

/**
 * Steer mode's guess: free hints first, else the classifier; null when the LLM call fails (the
 * review goes on without a type). A lighter type the files don't back up is never used.
 */
export async function guessForSteer(complete: (prompt: string) => Promise<string>, mr: { title: string; description?: string; sourceBranch?: string; labels?: string[] }, diff: string, files: string[]): Promise<ChangeTypeGuess | null> {
  const hint = hintFromMr(mr);
  if (hint && fitsFiles(hint.type, files)) return hint;
  const guess = await classifyChange(complete, mr, diff, files).catch(() => null);
  if (guess && !fitsFiles(guess.type, files)) return { type: "mixed", reason: `called ${guess.type}, but it changes other files too`, from: "llm" };
  return guess;
}

/** `off` | `label` | `steer`; anything else falls back to label. */
export const parseChangeTypeMode = (v: string | undefined): ChangeTypeMode => (v === "off" || v === "steer" ? v : "label");

/** Steer mode: what the reviewer should check for each type. */
export const CHANGE_TYPE_CHECKS: Record<ChangeType, string> = {
  feature: "New behavior: check it has tests for the main path and edge cases (empty, error, limits), docs or comments where users meet it, and no unrelated changes riding along.",
  bugfix: "A fix: check it addresses the root cause rather than the symptom, that a regression test reproduces the bug, and that the fix doesn't change unrelated behavior.",
  refactor: "Should not change behavior: flag anything that does (changed conditions, defaults, error handling, public signatures, ordering). Existing tests should pass unchanged; flag tests that were edited to pass.",
  performance: "Ask for evidence (a benchmark, a measurement, or clear reasoning about complexity), and check the faster path keeps results, errors and edge cases identical.",
  tests: "Tests only: check they assert real behavior (not implementation details), would fail if the code broke, and aren't flaky (timing, order, network). Don't penalize missing tests.",
  docs: "Docs: check accuracy against the code, broken links and examples that wouldn't run. Lighter review; don't penalize missing tests.",
  chore: "Chore / dependencies: check version bumps for breaking changes and lockfile consistency, and that nothing functional is hidden inside. Lighter review.",
  ci: "CI / build / config: check secrets aren't exposed, jobs still gate what they should, and caching or conditions don't silently skip steps.",
  revert: "A revert: check it cleanly undoes the named change and nothing else, and whether anything since depends on what's being removed.",
  mixed: "Mixed changes: review each part by its own kind, and note that splitting it into separate PRs would make it easier to review.",
};

export function changeTypePromptSection(mode: { steer?: ChangeType; ask?: boolean }): string {
  if (mode.steer) return `Change type (confirmed by the reviewer): ${mode.steer}.\n${CHANGE_TYPE_CHECKS[mode.steer]}\n\n`;
  if (mode.ask) return `Also fill change_type: what kind of change this is (one of ${CHANGE_TYPES.join(", ")}), with a one-sentence reason. It doesn't affect scores.\n\n`;
  return "";
}

/** For the review comment: "Type: Refactor (title prefix "refactor:")". */
export const describeChangeType = (t: ChangeType, reason?: string) => `${CHANGE_TYPE_LABELS[t]}${reason ? ` (${reason})` : ""}`;
