import { LlmReviewResponseSchema, type LlmReviewResponse } from "./schema.js";
import { LlmParseError, buildReviewJsonSchema, buildReviewPrompt, type LLMProvider, type ReviewInput } from "./provider.js";

const TOOL_NAME = "submit_pr_review";

/**
 * OpenCode Zen (https://opencode.ai/zen) — hosted OpenAI-compatible gateway with a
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

  async review(input: ReviewInput): Promise<LlmReviewResponse> {
    const baseUrl = (this.opts.baseUrl ?? "https://opencode.ai/zen/v1").replace(/\/$/, "");
    const schema = buildReviewJsonSchema(input.categories.map((c) => c.name));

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
      body: JSON.stringify({
        model: this.opts.model,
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
      }),
    });

    if (!res.ok) {
      throw new LlmParseError(`OpenCode Zen request failed: ${res.status} ${await res.text()}`);
    }

    const body = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
        };
      }>;
    };

    const message = body.choices?.[0]?.message;
    const toolCallArgs = message?.tool_calls?.[0]?.function?.arguments;
    const raw = toolCallArgs ?? message?.content;
    if (!raw) {
      throw new LlmParseError("OpenCode Zen response had neither a tool call nor message content", JSON.stringify(body, null, 2));
    }

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      throw new LlmParseError(`OpenCode Zen response was not valid JSON: ${(err as Error).message}`, raw);
    }

    const parsed = LlmReviewResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new LlmParseError(`Schema validation failed: ${parsed.error.message}`, raw);
    }
    return parsed.data;
  }
}
