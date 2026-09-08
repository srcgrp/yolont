import { AnthropicProvider } from "./anthropicProvider.js";
import { OllamaProvider } from "./ollamaProvider.js";
import { OpenCodeZenProvider } from "./opencodeZenProvider.js";
import type { LLMProvider } from "./provider.js";

export * from "./provider.js";
export * from "./schema.js";

export interface LlmEnv {
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  OPENCODE_ZEN_API_KEY?: string;
  OPENCODE_ZEN_MODEL?: string;
  OPENCODE_ZEN_BASE_URL?: string;
  OLLAMA_URL?: string;
  OLLAMA_MODEL?: string;
}

// Free tier rotates (see https://opencode.ai/zen/v1/models) — override with
// OPENCODE_ZEN_MODEL if this one has been retired.
const DEFAULT_OPENCODE_ZEN_FREE_MODEL = "deepseek-v4-flash-free";

/**
 * Claude API is the default (per team decision). OpenCode Zen is the free-tier
 * cloud fallback. Ollama is fully offline, used only if explicitly configured
 * and neither of the above is set.
 */
export function createLlmProvider(env: LlmEnv): LLMProvider {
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
  if (env.OLLAMA_URL) {
    return new OllamaProvider({ baseUrl: env.OLLAMA_URL, model: env.OLLAMA_MODEL ?? "qwen2.5-coder" });
  }
  throw new Error("No LLM provider configured: set ANTHROPIC_API_KEY, OPENCODE_ZEN_API_KEY, or OLLAMA_URL");
}
