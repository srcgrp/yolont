import { LlmReviewResponseSchema, type LlmReviewResponse } from "./schema.js";
import { LlmParseError, buildReviewJsonSchema, buildReviewPrompt, type LLMProvider, type ReviewInput } from "./provider.js";

/**
 * Local/self-hosted fallback (PRD R-9). Not the default — only used when
 * OLLAMA_URL is set and no ANTHROPIC_API_KEY is present. Same schema contract
 * as AnthropicProvider via Ollama's structured-output `format` parameter.
 */
export class OllamaProvider implements LLMProvider {
  constructor(private opts: { baseUrl: string; model: string }) {}

  async review(input: ReviewInput): Promise<LlmReviewResponse> {
    const res = await fetch(`${this.opts.baseUrl.replace(/\/$/, "")}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: this.opts.model,
        stream: false,
        format: buildReviewJsonSchema(input.categories.map((c) => c.name), input.zones?.map((h) => h.zone.id), !!input.reviewerFocus),
        messages: [{ role: "user", content: buildReviewPrompt(input) }],
      }),
    });

    if (!res.ok) {
      throw new LlmParseError(`Ollama request failed: ${res.status} ${await res.text()}`);
    }

    const body = (await res.json()) as { message?: { content?: string } };
    const content = body.message?.content;
    if (!content) {
      throw new LlmParseError("Ollama response had no message content");
    }

    let json: unknown;
    try {
      json = JSON.parse(content);
    } catch (err) {
      throw new LlmParseError(`Ollama response was not valid JSON: ${(err as Error).message}`, content);
    }

    const parsed = LlmReviewResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new LlmParseError(`Schema validation failed: ${parsed.error.message}`, content);
    }
    return parsed.data;
  }

  async complete(prompt: string): Promise<string> {
    const res = await fetch(`${this.opts.baseUrl.replace(/\/$/, "")}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: this.opts.model, stream: false, messages: [{ role: "user", content: prompt }] }),
    });
    if (!res.ok) throw new LlmParseError(`Ollama request failed: ${res.status} ${await res.text()}`);
    const content = ((await res.json()) as { message?: { content?: string } }).message?.content;
    if (!content) throw new LlmParseError("Ollama response had no message content");
    return content;
  }
}
