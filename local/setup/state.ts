import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import type { ForgeClient, ProjectRef } from "../../src/forge/types.js";
import { createProviderFromProfile } from "../../src/llm/index.js";
import { loadRubric } from "../../src/rubric/loader.js";
import { RubricSchema } from "../../src/rubric/schema.js";
import { LLM_ENV_KEYS, loadConfig, type LlmProfile } from "../config/config.js";
import { getSecret } from "../config/secrets.js";
import { resolveProjectFiles } from "../conventions/resolve.js";
import { forgeToken } from "../forge.js";
import { DEFAULT_RUBRIC_PATH, userProjectDir } from "../paths.js";

/**
 * Setup core shared by the TUI wizard and (Phase 5) the panel checklist: what's missing,
 * and the save/test operations behind each step. No prompts here.
 */
export type Step = "forge" | "llm" | "conventions" | "zones" | "weights";

export interface ProjectCtx {
  host?: string;
  projectPath?: string;
}

/** Per-project answers that aren't files themselves — so a "keep defaults" isn't re-asked every run. */
export interface SetupState {
  weights?: "default" | "custom";
  /** Zones are optional: "skip" means don't ask again. */
  zones?: "skip";
}

const statePath = (host: string, path: string) => join(userProjectDir(host, path), "setup.yaml");

export function readSetupState(host: string, path: string): SetupState {
  const p = statePath(host, path);
  return existsSync(p) ? ((yaml.load(readFileSync(p, "utf8")) as SetupState | null) ?? {}) : {};
}

export function writeSetupState(host: string, path: string, patch: SetupState): void {
  const p = statePath(host, path);
  mkdirSync(userProjectDir(host, path), { recursive: true });
  writeFileSync(p, yaml.dump({ ...readSetupState(host, path), ...patch }));
}

export function missingSteps(ctx: ProjectCtx, env: NodeJS.ProcessEnv = process.env): Step[] {
  const config = loadConfig();
  const missing: Step[] = [];
  const forge = ctx.host ? config.forges.find((f) => f.host === ctx.host) : undefined;
  const type = forge?.type ?? (ctx.host === "github.com" ? "github" : undefined);
  if (!ctx.host || !type || !forgeToken(ctx.host, type, env)) missing.push("forge");

  const profile = config.llmProfiles.find((p) => p.name === config.defaultLlmProfile) ?? config.llmProfiles[0];
  const profileUsable = profile && (profile.provider === "ollama" || !!getSecret(`llm:${profile.name}`));
  if (!profileUsable && !LLM_ENV_KEYS.some((k) => env[k])) missing.push("llm");

  if (ctx.host && ctx.projectPath && !resolveProjectFiles(ctx.host, ctx.projectPath).conventions) missing.push("conventions");
  if (ctx.host && ctx.projectPath && !resolveProjectFiles(ctx.host, ctx.projectPath).zones && readSetupState(ctx.host, ctx.projectPath).zones !== "skip") missing.push("zones");
  if (ctx.host && ctx.projectPath && resolveProjectFiles(ctx.host, ctx.projectPath).rubric === DEFAULT_RUBRIC_PATH && !readSetupState(ctx.host, ctx.projectPath).weights) {
    missing.push("weights");
  }
  return missing;
}

// ---- forge ----

/** Proves the token works for this project: who am I + can I see it. */
export async function testForge(forge: ForgeClient, project: ProjectRef): Promise<{ username: string; pathWithNamespace: string }> {
  const [me, p] = await Promise.all([forge.getCurrentUser(), forge.getProject(project)]);
  return { username: me.username, pathWithNamespace: p.pathWithNamespace };
}

/** Where to create a token, prefilled where the forge supports it. */
export function tokenHelpUrl(type: "gitlab" | "github", host: string, baseUrl?: string): string {
  if (type === "github") return `https://${host}/settings/tokens/new?scopes=repo&description=Ethos`;
  return `${(baseUrl ?? `https://${host}`).replace(/\/$/, "")}/-/user_settings/personal_access_tokens?name=Ethos&scopes=api`;
}

// ---- llm ----

/** A real review call on a one-line diff — proves key, model, base URL and JSON-schema output all work. */
export async function testLlmProfile(profile: Pick<LlmProfile, "provider" | "model" | "baseUrl">, apiKey: string | undefined): Promise<void> {
  const res = await createProviderFromProfile(profile, apiKey).review({
    diff: "diff --git a/hello.ts b/hello.ts\n--- a/hello.ts\n+++ b/hello.ts\n@@ -0,0 +1 @@\n+export const hello = () => \"hi\";\n",
    truncated: false,
    conventions: "",
    categories: [{ name: "smoke_test", description: "Connectivity check. Score 100 unless the diff is empty." }],
    authorHistorySummary: "",
  });
  if (!res.categories.some((c) => c.category === "smoke_test")) throw new Error("The model answered, but not in the expected review format.");
}

// ---- weights ----

/** Applied only when the rubric's category names match the preset's exactly. */
export const WEIGHT_PRESETS: Record<string, { label: string; weights: Record<string, number> }> = {
  conventions: { label: "Conventions-first (default)", weights: { conventions: 30, maintainability: 30, ai_authenticity: 20, security: 12, pr_hygiene: 8 } },
  balanced: { label: "Balanced", weights: { conventions: 20, maintainability: 20, ai_authenticity: 20, security: 20, pr_hygiene: 20 } },
  security: { label: "Security-first", weights: { security: 35, conventions: 20, maintainability: 20, ai_authenticity: 15, pr_hygiene: 10 } },
};

export function presetFits(weights: Record<string, number>, names: string[]): boolean {
  const keys = Object.keys(weights);
  return keys.length === names.length && names.every((n) => n in weights);
}

/** Scales to sum 100 with whole numbers (largest remainder, so it always lands on exactly 100). */
export function normalizeWeights(weights: Record<string, number>): Record<string, number> {
  const entries = Object.entries(weights);
  const total = entries.reduce((s, [, w]) => s + w, 0);
  if (total <= 0) return Object.fromEntries(entries.map(([k], i) => [k, Math.floor(100 / entries.length) + (i < 100 % entries.length ? 1 : 0)]));
  const exact = entries.map(([k, w]) => ({ k, v: (w / total) * 100 }));
  const out = exact.map((e) => ({ ...e, floor: Math.floor(e.v) }));
  let rest = 100 - out.reduce((s, e) => s + e.floor, 0);
  for (const e of [...out].sort((a, b) => b.v - b.floor - (a.v - a.floor))) if (rest-- > 0) e.floor++;
  return Object.fromEntries(out.map((e) => [e.k, e.floor]));
}

/**
 * `null` = keep the built-in rubric (remembered, not re-asked). Otherwise writes the project's
 * own rubric.yml — the current rubric with new weights — to the user project dir, where
 * resolveProjectFiles picks it up. Commit it as .ethos/rubric.yml to share it with the team/CI.
 * ponytail: a copy, so later changes to the built-in rubric's other fields don't flow into it.
 */
export function saveWeights(host: string, path: string, weights: Record<string, number> | null): string | null {
  if (!weights) {
    writeSetupState(host, path, { weights: "default" });
    return null;
  }
  const source = resolveProjectFiles(host, path).rubric;
  const raw = yaml.load(readFileSync(source, "utf8")) as { categories: { name: string; weight: number }[] };
  for (const c of raw.categories) if (c.name in weights) c.weight = weights[c.name]!;
  RubricSchema.parse(raw); // must still sum to 100 etc. — never write a rubric the loader rejects
  const out = join(userProjectDir(host, path), "rubric.yml");
  mkdirSync(userProjectDir(host, path), { recursive: true });
  writeFileSync(out, `# Ethos rubric for ${host}/${path} — weights set by \`ethos setup\`. Copy to .ethos/rubric.yml in the repo to share it.\n${yaml.dump(raw)}`);
  writeSetupState(host, path, { weights: "custom" });
  return out;
}

export function currentWeights(host: string, path: string): { weights: Record<string, number>; rubricPath: string; fromRepo: boolean } {
  const rubricPath = resolveProjectFiles(host, path).rubric;
  const rubric = loadRubric(rubricPath);
  return {
    weights: Object.fromEntries(rubric.categories.map((c) => [c.name, c.weight])),
    rubricPath,
    // Not the built-in and not ours: it's the repo's committed .ethos/rubric.yml, which wins.
    fromRepo: rubricPath !== DEFAULT_RUBRIC_PATH && !rubricPath.startsWith(userProjectDir(host, path)),
  };
}
