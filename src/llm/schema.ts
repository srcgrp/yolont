import { z } from "zod";
import { ChangeTypeSchema } from "../changeType.js";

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

export const ZoneVerdictSchema = z.object({
  zone_id: z.string(),
  impact: z.enum(["none", "low", "high"]),
  verdict: z.string(),
});

export const LlmReviewResponseSchema = z.object({
  categories: z.array(LlmCategoryResultSchema),
  // Separate from scoring by design. `.catch` so a model that drops
  // or mangles this optional block never fails the whole review.
  zone_verdicts: z.array(ZoneVerdictSchema).optional().catch(undefined),
  // Only requested when the reviewer gave a focus; same never-fail treatment.
  focus_notes: z.string().optional().catch(undefined),
  // Label mode asks for it; never fails the review either.
  change_type: z.object({ type: ChangeTypeSchema, reason: z.string() }).optional().catch(undefined),
});

export type ZoneVerdict = z.infer<typeof ZoneVerdictSchema>;

export type LlmCategoryResult = z.infer<typeof LlmCategoryResultSchema>;
export type LlmReviewResponse = z.infer<typeof LlmReviewResponseSchema>;
