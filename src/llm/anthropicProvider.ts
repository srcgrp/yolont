import Anthropic from "@anthropic-ai/sdk";
import { LlmReviewResponseSchema, type LlmReviewResponse } from "./schema.js";
import { LlmParseError, buildReviewJsonSchema, buildReviewPrompt, type LLMProvider, type ReviewInput } from "./provider.js";

const REVIEW_TOOL_NAME = "submit_pr_review";

export class AnthropicProvider implements LLMProvider {
  private client: Anthropic;
  private model: string;

  constructor(opts: { apiKey: string; model?: string }) {
    this.client = new Anthropic({ apiKey: opts.apiKey });
    this.model = opts.model ?? "claude-sonnet-5";
  }

  async review(input: ReviewInput): Promise<LlmReviewResponse> {
    const schema = buildReviewJsonSchema(input.categories.map((c) => c.name), input.zones?.map((h) => h.zone.id), !!input.reviewerFocus) as Anthropic.Tool.InputSchema;
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: 4096,
      tools: [
        {
          name: REVIEW_TOOL_NAME,
          description: "Submit the structured PR review, one entry per requested category.",
          input_schema: schema,
        },
      ],
      tool_choice: { type: "tool", name: REVIEW_TOOL_NAME },
      messages: [{ role: "user", content: buildReviewPrompt(input) }],
    });

    const toolUse = response.content.find((block) => block.type === "tool_use");
    if (!toolUse || toolUse.type !== "tool_use") {
      throw new LlmParseError("Model response did not include a tool_use block", JSON.stringify(response.content, null, 2));
    }

    const parsed = LlmReviewResponseSchema.safeParse(toolUse.input);
    if (!parsed.success) {
      throw new LlmParseError(`Schema validation failed: ${parsed.error.message}`, JSON.stringify(toolUse.input, null, 2));
    }
    return parsed.data;
  }
}
