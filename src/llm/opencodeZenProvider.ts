import { LlmReviewResponseSchema, type LlmReviewResponse } from "./schema.js";
import { LlmParseError, buildReviewJsonSchema, buildReviewPrompt, type LLMProvider, type ReviewInput } from "./provider.js";

const TOOL_NAME = "submit_pr_review";

/**
 * Any OpenAI-compatible /v1 gateway: OpenCode (https://opencode.ai/zen, formerly "Zen"),
 * OpenAI, OpenRouter, … Defaults to OpenCode, which has a
 * rotating set of free models. Same schema contract as the other providers via
 * OpenAI-style function-calling (`tools` + forced `tool_choice`).
 *
 * Free models are smaller and sometimes ignore forced tool-calling and answer with
 * plain JSON in the message content instead — this provider falls back to parsing
 * that directly rather than treating it as a hard failure.
 *
 * The Go gateway (zen/go) requires an `x-opencode-session` header to route the
 * request — without it the provider rejects with `MissingSessionID`. Generate
 * one lazily so plain Zen callers (no session needed) don't send it.
 */
export class OpenCodeZenProvider implements LLMProvider {
  private sessionId: string | undefined;

  constructor(private opts: { apiKey: string; model: string; baseUrl?: string; useSession?: boolean }) {}

  /** Errors name the host the request went to (api.openai.com, opencode.ai, …), not a fixed brand. */
  private get label(): string {
    try {
      return new URL(this.opts.baseUrl ?? "https://opencode.ai/zen/v1").host;
    } catch {
      return "LLM gateway";
    }
  }

  async review(input: ReviewInput): Promise<LlmReviewResponse> {
    const schema = buildReviewJsonSchema(input.categories.map((c) => c.name), input.zones?.map((h) => h.zone.id), !!input.reviewerFocus);

    const { toolCallArgs, content } = await this.stream({
      model: this.opts.model,
      stream: true,
      messages: [{ role: "user", content: buildReviewPrompt(input) }],
      tools: [
        {
          type: "function",
          function: {
            name: TOOL_NAME,
            description: "Submit the structured PR review, one entry per requested category.",
            parameters: schema,
          },
        },
      ],
      tool_choice: { type: "function", function: { name: TOOL_NAME } },
    });

    const raw = toolCallArgs || content;
    if (!raw) {
      throw new LlmParseError(`${this.label} response had neither a tool call nor message content`);
    }

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      throw new LlmParseError(`${this.label} response was not valid JSON: ${(err as Error).message}`, raw);
    }

    const parsed = LlmReviewResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new LlmParseError(`Schema validation failed: ${parsed.error.message}`, raw);
    }
    return parsed.data;
  }

  async complete(prompt: string): Promise<string> {
    const { content } = await this.stream({ model: this.opts.model, stream: true, messages: [{ role: "user", content: prompt }] });
    if (!content) throw new LlmParseError(`${this.label} response had no message content`);
    return content;
  }

  /** POSTs a streamed chat completion; returns the concatenated tool-call args and message content (reasoning deltas ignored). */
  private async stream(body: Record<string, unknown>): Promise<{ toolCallArgs: string; content: string }> {
    const baseUrl = (this.opts.baseUrl ?? "https://opencode.ai/zen/v1").replace(/\/$/, "");
    if (this.opts.useSession && !this.sessionId) {
      this.sessionId = crypto.randomUUID();
    }

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.opts.apiKey}`,
        ...(this.sessionId ? { "x-opencode-session": this.sessionId } : {}),
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new LlmParseError(`${this.label} request failed: ${res.status} ${await res.text()}`);
    }

    // Streamed SSE: reasoning models can think for 5+ min on a big diff, past undici's
    // 300s headers timeout ("fetch failed"). Streaming gets headers back immediately and
    // keeps bytes flowing, so neither that nor an idle NAT/VPN drop kills the request.
    let toolCallArgs = "";
    let content = "";
    let buffer = "";
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        const data = line.startsWith("data:") ? line.slice(5).trim() : "";
        if (!data || data === "[DONE]") continue;
        const delta = (
          JSON.parse(data) as {
            choices?: Array<{ delta?: { content?: string | null; tool_calls?: Array<{ function?: { arguments?: string } }> } }>;
          }
        ).choices?.[0]?.delta;
        toolCallArgs += delta?.tool_calls?.[0]?.function?.arguments ?? "";
        content += delta?.content ?? "";
      }
    }

    return { toolCallArgs, content };
  }
}
