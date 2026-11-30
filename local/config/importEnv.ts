import type { YolontConfig, LlmProfile } from "./config.js";

export interface EnvImport {
  config: YolontConfig;
  /** secret name -> value, to hand to setSecret. */
  secrets: Record<string, string>;
  skipped: string[];
}

/**
 * Maps a pre-Yolont .env onto config + secrets, merged into `base` (same host/profile name
 * replaces). Per-run CI vars (CI_PROJECT_ID, CI_MERGE_REQUEST_IID, …) are not config and are
 * ignored. Profiles are added in createLlmProvider's precedence order, and the first one
 * becomes the default, so the provider that ran before the import still runs after it.
 */
export function importEnv(env: Record<string, string | undefined>, base: YolontConfig): EnvImport {
  const config: YolontConfig = structuredClone(base);
  const secrets: Record<string, string> = {};
  const skipped: string[] = [];
  const val = (k: string) => (env[k]?.trim() ? env[k]!.trim() : undefined);

  const serverUrl = val("CI_SERVER_URL");
  if (serverUrl) {
    const url = new URL(serverUrl);
    const host = url.host.toLowerCase();
    config.forges = [...config.forges.filter((f) => f.host !== host), { host, type: "gitlab", ...((url.protocol === "http:" || url.pathname !== "/") && { url: serverUrl.replace(/\/$/, "") }) }];
    config.defaultForge ??= host;
    const token = val("GITLAB_API_TOKEN");
    if (token) secrets[`forge:${host}`] = token;
  } else if (val("GITLAB_API_TOKEN")) skipped.push("GITLAB_API_TOKEN (no CI_SERVER_URL to attach it to)");

  const profiles: { profile: LlmProfile; key?: string }[] = [];
  if (val("ANTHROPIC_API_KEY")) profiles.push({ profile: { name: "anthropic", provider: "anthropic", model: val("ANTHROPIC_MODEL") ?? "claude-sonnet-5" }, key: val("ANTHROPIC_API_KEY") });
  if (val("OPENCODE_ZEN_API_KEY"))
    profiles.push({
      profile: { name: "opencode-zen", provider: "openai-compatible", model: val("OPENCODE_ZEN_MODEL") ?? "deepseek-v4-flash-free", baseUrl: val("OPENCODE_ZEN_BASE_URL") ?? "https://opencode.ai/zen/v1" },
      key: val("OPENCODE_ZEN_API_KEY"),
    });
  if (val("OPENCODE_ZEN_GO_API_KEY"))
    profiles.push({
      profile: { name: "opencode-zen-go", provider: "openai-compatible", model: val("OPENCODE_ZEN_GO_MODEL") ?? "deepseek-v4-flash-free", baseUrl: val("OPENCODE_ZEN_GO_BASE_URL") ?? "https://opencode.ai/zen/go/v1" },
      key: val("OPENCODE_ZEN_GO_API_KEY"),
    });
  if (val("OMNI_API_KEY")) {
    const baseUrl = val("OMNI_BASE_URL");
    if (baseUrl) profiles.push({ profile: { name: "omni", provider: "openai-compatible", model: val("OMNI_MODEL") ?? "google/gemini-3.7-flash", baseUrl }, key: val("OMNI_API_KEY") });
    else skipped.push("OMNI_API_KEY (set OMNI_BASE_URL — there is no built-in default gateway)");
  }
  if (val("OLLAMA_URL")) profiles.push({ profile: { name: "ollama", provider: "ollama", model: val("OLLAMA_MODEL") ?? "qwen2.5-coder", baseUrl: val("OLLAMA_URL") } });

  for (const { profile, key } of profiles) {
    config.llmProfiles = [...config.llmProfiles.filter((p) => p.name !== profile.name), profile];
    if (key) secrets[`llm:${profile.name}`] = key;
  }
  if (profiles[0]) config.defaultLlmProfile ??= profiles[0].profile.name;

  if (val("TYPESAFE_API_KEY")) secrets.jev = val("TYPESAFE_API_KEY")!;
  const threshold = val("JEV_NOISE_THRESHOLD") ? Number(val("JEV_NOISE_THRESHOLD")) : undefined;
  const jev = {
    ...config.jev,
    ...(val("JEV_MODEL") && { model: val("JEV_MODEL") }),
    ...(threshold !== undefined && threshold >= 0 && threshold <= 1 && { threshold }),
    ...(val("JEV_DISABLED") && { disabled: /^(1|true)$/i.test(val("JEV_DISABLED")!) }),
  };
  if (Object.keys(jev).length > 0) config.jev = jev;

  return { config, secrets, skipped };
}
