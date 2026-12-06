import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import { z } from "zod";
import { CONFIG_DIR } from "../paths.js";
import { getSecret } from "./secrets.js";

export const CONFIG_PATH = join(CONFIG_DIR, "config.yaml");

const ForgeSchema = z.object({
  /** Bare host, the key everything else uses: "gitlab.com", "git.example.com:8443". */
  host: z.string().min(1),
  type: z.enum(["gitlab", "github"]),
  /** API base URL; defaults to https://<host>. */
  url: z.string().url().optional(),
});

const LlmProfileSchema = z.object({
  name: z.string().min(1),
  /** openai-compatible covers OpenCode Zen, OpenRouter, any /v1/chat/completions gateway. */
  provider: z.enum(["anthropic", "openai-compatible", "ollama"]),
  model: z.string().min(1),
  baseUrl: z.string().url().optional(),
});

const SourceSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  url: z.string().min(1),
  projects: z.array(z.string()).default([]),
  /** Git host, kept only when the address has none (a local path). Projects on other hosts can't use it. */
  host: z.string().optional(),
  /** Sync on its own after each review and when the panel starts. */
  autoSync: z.boolean().default(true),
  /** Your own sending mode for this repo; unset = the team's default (`review:` on its main). Personal, never synced. */
  sending: z.enum(["review", "direct"]).optional(),
});

const ConfigSchema = z.object({
  forges: z.array(ForgeSchema).default([]),
  defaultForge: z.string().optional(),
  llmProfiles: z.array(LlmProfileSchema).default([]),
  defaultLlmProfile: z.string().optional(),
  jev: z.object({ model: z.string().optional(), threshold: z.number().min(0).max(1).optional(), disabled: z.boolean().optional() }).optional(),
  /** Memory repos: who you are in team data repos — your records folder. */
  member: z.object({ id: z.string().regex(/^[a-z0-9-]+$/), name: z.string() }).optional(),
  /** Team data repos. `projects` is YOUR list of what you share there ("host/path"): a project is
   * only ever exported when both this list and the repo's manifest name it. */
  sources: z.array(SourceSchema).optional(),
  /** Wizard look: Nerd Font icons ("nerd") or plain text. Asked once. */
  icons: z.enum(["nerd", "plain"]).optional(),
  /** Run through npx: the offer to install the `yolont` command was answered (asked once). */
  installOffered: z.boolean().optional(),
  /** Save limit for conventions files (default 300 lines; they go into every review prompt). */
  conventionsMaxLines: z.number().int().min(20).max(2000).optional(),
  /** Change type (src/changeType.ts): off, label (named with the review) or steer (settled first, then type-specific checks). */
  changeType: z.enum(["off", "label", "steer"]).optional(),
  /** Finding verification: voter i uses this saved LLM profile (default: the review's own). */
  verifyProfiles: z.array(z.string()).optional(),
  /** Projects ("host/path") you chose to keep on your own memory only, so the wizard doesn't ask again. */
  localProjects: z.array(z.string()).optional(),
});

export type YolontConfig = z.infer<typeof ConfigSchema>;
export type ForgeConfig = z.infer<typeof ForgeSchema>;
export type LlmProfile = z.infer<typeof LlmProfileSchema>;
export type SourceConfig = z.infer<typeof SourceSchema>;

/** Never contains secrets — those go through secrets.ts, keyed `forge:<host>` / `llm:<name>` / `jev`. */
export function loadConfig(path = CONFIG_PATH): YolontConfig {
  if (!existsSync(path)) return ConfigSchema.parse({});
  const parsed = ConfigSchema.safeParse(yaml.load(readFileSync(path, "utf8")) ?? {});
  if (!parsed.success) throw new Error(`Invalid ${path}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

export function saveConfig(config: YolontConfig, path = CONFIG_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `# Yolont config — no secrets here (see \`yolont config show\` for where they live).\n${yaml.dump(ConfigSchema.parse(config))}`);
}

/** Any of these in the shell selects an LLM provider directly (createLlmProvider), bypassing profiles. */
export const LLM_ENV_KEYS = ["ANTHROPIC_API_KEY", "OPENCODE_ZEN_API_KEY", "OPENCODE_ZEN_GO_API_KEY", "OMNI_API_KEY", "OLLAMA_URL"] as const;

export const forgeUrl = (f: ForgeConfig) => f.url ?? `https://${f.host}`;

/**
 * Bridge until the forge/LLM code reads config directly (Phase 1/2): fills the env vars
 * the existing code reads, from config + secrets, **only where unset** — shell env and
 * CI variables always win. Returns the names it filled, for `config show`.
 */
export function applyConfigToEnv(config: YolontConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  const filled: string[] = [];
  const put = (k: string, v: string | undefined) => {
    if (v !== undefined && v !== "" && !env[k]) {
      env[k] = v;
      filled.push(k);
    }
  };

  const forge = config.forges.find((f) => f.host === config.defaultForge) ?? config.forges[0];
  // ponytail: one default forge feeds CI_SERVER_URL; per-MR forge choice comes with `review <url>` in Phase 1.
  if (forge?.type === "gitlab") {
    put("CI_SERVER_URL", forgeUrl(forge));
    put("GITLAB_API_TOKEN", getSecret(`forge:${forge.host}`));
  }

  const profile = config.llmProfiles.find((p) => p.name === config.defaultLlmProfile) ?? config.llmProfiles[0];
  // createLlmProvider picks the first provider whose key is set, so only fill one — and
  // only if the shell hasn't already chosen one, or we'd silently override that choice.
  if (profile && !LLM_ENV_KEYS.some((k) => env[k])) {
    const key = getSecret(`llm:${profile.name}`);
    if (profile.provider === "anthropic") {
      put("ANTHROPIC_API_KEY", key);
      put("ANTHROPIC_MODEL", profile.model);
    } else if (profile.provider === "openai-compatible") {
      put("OPENCODE_ZEN_API_KEY", key);
      put("OPENCODE_ZEN_MODEL", profile.model);
      put("OPENCODE_ZEN_BASE_URL", profile.baseUrl);
    } else {
      put("OLLAMA_URL", profile.baseUrl ?? "http://localhost:11434");
      put("OLLAMA_MODEL", profile.model);
    }
  }

  put("TYPESAFE_API_KEY", getSecret("jev"));
  put("JEV_MODEL", config.jev?.model);
  put("JEV_NOISE_THRESHOLD", config.jev?.threshold?.toString());
  if (config.jev?.disabled) put("JEV_DISABLED", "1");
  lastFilled.set(env, filled);
  return filled;
}

const lastFilled = new WeakMap<NodeJS.ProcessEnv, string[]>();

/** Env vars the last applyConfigToEnv filled — anything else set was set by the user's shell. */
export const configFilledKeys = (env: NodeJS.ProcessEnv = process.env): string[] => lastFilled.get(env) ?? [];

/** After the wizard changes config: drop what the last apply filled (never shell-set vars), then apply again. */
export function reapplyConfigToEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  for (const k of lastFilled.get(env) ?? []) delete env[k];
  return applyConfigToEnv(loadConfig(), env);
}
