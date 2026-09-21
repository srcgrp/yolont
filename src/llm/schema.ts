import { z } from "zod";

export const SeveritySchema = z.enum(["minor", "major", "critical"]);

export const LlmFindingSchema = z.object({
  severity: SeveritySchema,
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  issue: z.string(),
  suggestion: z.string().optional(),
});

export const LlmCategoryResultSchema = z.object({
  category: z.string(),
  // Advisory only — the score engine recomputes from findings (see scoring/engine.ts) and
  // never reads this field. Optional because some free models omit it despite the
  // schema/prompt asking for it.
  score: z.number().min(0).max(100).optional(),
  findings: z.array(LlmFindingSchema),
  summary: z.string(),
});

export const LlmReviewResponseSchema = z.object({
  categories: z.array(LlmCategoryResultSchema),
});

export type LlmCategoryResult = z.infer<typeof LlmCategoryResultSchema>;
export type LlmReviewResponse = z.infer<typeof LlmReviewResponseSchema>;
