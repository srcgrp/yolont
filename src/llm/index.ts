import { AnthropicProvider } from "./anthropicProvider.js";
import { OllamaProvider } from "./ollamaProvider.js";
import { OpenCodeZenProvider } from "./opencodeZenProvider.js";
import type { LLMProvider, ReviewInput } from "./provider.js";
import { sanitizeReviewResponse } from "./sanitizeTone.js";
import type { LlmReviewResponse } from "./schema.js";

export * from "./provider.js";
export * from "./schema.js";
export { sanitizeReviewText, sanitizeReviewResponse } from "./sanitizeTone.js";
export { filterNoiseWithJev, groundFindings, jevEnabled, type JevEnv } from "./jevValidate.js";
export { resolveVerification, verifyFindings, type VerifyResult } from "./verify.js";

export interface LlmEnv {
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  OPENCODE_ZEN_API_KEY?: string;
  OPENCODE_ZEN_MODEL?: string;
  OPENCODE_ZEN_BASE_URL?: string;
  OPENCODE_ZEN_GO_API_KEY?: string;
  OPENCODE_ZEN_GO_MODEL?: string;
  OPENCODE_ZEN_GO_BASE_URL?: string;
  OMNI_API_KEY?: string;
  OMNI_MODEL?: string;
  OMNI_BASE_URL?: string;
  OLLAMA_URL?: string;
  OLLAMA_MODEL?: string;
}

// Free tier rotates (see https://opencode.ai/zen/v1/models) — override with
// OPENCODE_ZEN_MODEL if this one has been retired.
const DEFAULT_OPENCODE_ZEN_FREE_MODEL = "deepseek-v4-flash-free";
const DEFAULT_OPENCODE_ZEN_GO_BASE_URL = "https://opencode.ai/zen/go/v1";

/**
 * Claude API is the default (per team decision). OpenCode Zen is the free-tier
 * cloud fallback, OpenCode Zen Go is a second cloud fallback tier (separate
 * gateway/key). Omni is a paid OpenAI-compatible gateway (same wire protocol
 * as OpenCode Zen, just a different host/key), used if configured and none
 * of the above is set. Ollama is fully offline, used only if explicitly
 * configured and none of the above is set.
 */
export function createLlmProvider(env: LlmEnv): LLMProvider {
  return withToneSanitizer(createRawLlmProvider(env));
}

/** A saved LLM profile (see local/config). openai-compatible covers OpenCode Zen, OpenRouter, OpenAI, any /v1 gateway. */
export interface LlmProfileSpec {
  provider: "anthropic" | "openai-compatible" | "ollama";
  model: string;
  baseUrl?: string;
}

export function createProviderFromProfile(profile: LlmProfileSpec, apiKey: string | undefined): LLMProvider {
  if (profile.provider === "ollama") return withToneSanitizer(new OllamaProvider({ baseUrl: profile.baseUrl ?? "http://localhost:11434", model: profile.model }));
  if (!apiKey) throw new Error(`No API key for this ${profile.provider} profile.`);
  if (profile.provider === "anthropic") return withToneSanitizer(new AnthropicProvider({ apiKey, model: profile.model }));
  if (!profile.baseUrl) throw new Error("An openai-compatible profile needs a base URL (the gateway's /v1 URL).");
  return withToneSanitizer(new OpenCodeZenProvider({ apiKey, model: profile.model, baseUrl: profile.baseUrl }));
}

function createRawLlmProvider(rawEnv: LlmEnv): LLMProvider {
  // CI passes unset variables as "" (GitHub's `${{ vars.X }}`, GitLab's empty CI/CD variables), and
  // `??` keeps "" — an empty model id then reaches the API as a 400. Empty means unset.
  const env = Object.fromEntries(Object.entries(rawEnv).filter(([, v]) => v !== "")) as LlmEnv;
  if (env.ANTHROPIC_API_KEY) {
    return new AnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL });
  }
  if (env.OPENCODE_ZEN_API_KEY) {
    return new OpenCodeZenProvider({
      apiKey: env.OPENCODE_ZEN_API_KEY,
      model: env.OPENCODE_ZEN_MODEL ?? DEFAULT_OPENCODE_ZEN_FREE_MODEL,
      baseUrl: env.OPENCODE_ZEN_BASE_URL,
    });
  }
  if (env.OPENCODE_ZEN_GO_API_KEY) {
    return new OpenCodeZenProvider({
      apiKey: env.OPENCODE_ZEN_GO_API_KEY,
      model: env.OPENCODE_ZEN_GO_MODEL ?? DEFAULT_OPENCODE_ZEN_FREE_MODEL,
      baseUrl: env.OPENCODE_ZEN_GO_BASE_URL ?? DEFAULT_OPENCODE_ZEN_GO_BASE_URL,
      useSession: true,
    });
  }
  if (env.OMNI_API_KEY) {
    // No built-in default host: a key alone must not silently send code to someone's gateway.
    if (!env.OMNI_BASE_URL) throw new Error("OMNI_API_KEY is set but OMNI_BASE_URL is not — set the gateway's /v1 URL.");
    return new OpenCodeZenProvider({
      apiKey: env.OMNI_API_KEY,
      model: env.OMNI_MODEL ?? "google/gemini-3.7-flash",
      baseUrl: env.OMNI_BASE_URL,
    });
  }
  if (env.OLLAMA_URL) {
    return new OllamaProvider({ baseUrl: env.OLLAMA_URL, model: env.OLLAMA_MODEL ?? "qwen2.5-coder" });
  }
  throw new Error(
    "No LLM provider configured: set ANTHROPIC_API_KEY, OPENCODE_ZEN_API_KEY, OPENCODE_ZEN_GO_API_KEY, OMNI_API_KEY, or OLLAMA_URL",
  );
}

/**
 * Every provider's raw prose tends to read "rich and heavy" (LLM hedging/filler) rather
 * than like a teammate's comment. Wrapping here — instead of inside each provider — means
 * every call site (CI's src/index.ts and the local review TUI) gets plain-tone output for
 * free, with no per-provider duplication.
 */
function withToneSanitizer(provider: LLMProvider): LLMProvider {
  return {
    review: async (input: ReviewInput): Promise<LlmReviewResponse> => sanitizeReviewResponse(await provider.review(input)),
    // Unsanitized: tone cleanup is for review prose, not generated files.
    complete: (prompt) => provider.complete(prompt),
  };
}
