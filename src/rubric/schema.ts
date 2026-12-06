import { z } from "zod";

export const CategoryTypeSchema = z.enum(["deterministic", "llm", "hybrid"]);
export type CategoryType = z.infer<typeof CategoryTypeSchema>;

export const CategorySchema = z.object({
  name: z.string().min(1),
  weight: z.number().min(0).max(100),
  type: CategoryTypeSchema,
  // Required for deterministic/hybrid categories. One of: "diff_size", "test_report",
  // or "job:<substring>" (matched against this pipeline's job names). "secrets" is not
  // a valid source here — the gitleaks scan is an unconditional pre-check in index.ts
  // that runs before any category is scored; a hit short-circuits the whole run before
  // this code path is reached, so wiring it as a source can only ever produce a
  // constant pass-through score (a real bug this schema previously allowed).
  source: z.string().optional(),
  min_coverage: z.number().min(0).max(100).optional(),
  // Fed to the LLM as rubric context for llm/hybrid categories. Falls back to a generic prompt if omitted.
  description: z.string().optional(),
});
export type Category = z.infer<typeof CategorySchema>;

export const SeverityPenaltiesSchema = z.object({
  minor: z.number().min(0).default(3),
  major: z.number().min(0).default(8),
  critical: z.number().min(0).default(20),
});

// Findings are scored as density, not raw count: each penalty is multiplied by
// clamp((reference_size / mr_size) ^ exponent, min_factor, max_factor), where
// mr_size = changed_lines + lines_per_file * changed_files. exponent 0 disables scaling.
export const VolumeScalingSchema = z.object({
  reference_size: z.number().positive().default(200),
  lines_per_file: z.number().min(0).default(30),
  exponent: z.number().min(0).default(0.7),
  min_factor: z.number().positive().default(0.25),
  max_factor: z.number().positive().default(3),
}).refine((v) => v.min_factor <= v.max_factor, { message: "min_factor must be <= max_factor", path: ["min_factor"] });
export type VolumeScaling = z.infer<typeof VolumeScalingSchema>;

export const DEFAULT_VOLUME_SCALING: VolumeScaling = {
  reference_size: 200,
  lines_per_file: 30,
  exponent: 0.7,
  min_factor: 0.25,
  max_factor: 3,
};

// Re-review across pushes to the same PR (CI only — local reviews are one-shot).
// Remembers each round's findings in the PR comment, tags them new / still open / fixed,
// tags findings on unchanged context lines as pre-existing, and can cap LLM rounds.
export const RereviewSchema = z.object({
  enabled: z.boolean().default(true),
  /** LLM review rounds per PR before Yolont stops re-reviewing automatically. 0 = no limit. */
  max_rounds: z.number().int().min(0).max(50).default(0),
  /** Penalty multiplier for findings on lines the PR didn't change. 0 = listed, not penalized. */
  preexisting_penalty_factor: z.number().min(0).max(1).default(0),
  /** Adding this PR label allows one more review past the cap (Yolont removes it after). */
  label: z.string().min(1).default("yolont-rereview"),
});
export type Rereview = z.infer<typeof RereviewSchema>;

/** Second-pass check of the review's findings (src/llm/verify.ts). Off by default: it costs one LLM call per voter. */
export const VerificationSchema = z
  .object({
    enabled: z.boolean().default(false),
    voters: z.number().int().min(1).max(5).default(1),
    min_agree: z.number().int().min(1).max(5).default(1),
    max_findings: z.number().int().min(1).max(100).default(20),
    max_diff_bytes: z.number().int().positive().default(60_000),
    timeout_ms: z.number().int().positive().default(60_000),
    /** More rejected than this share of ≥5 findings = suspected verifier failure (or a diff talking it round): keep all. */
    max_drop_ratio: z.number().min(0).max(1).default(0.8),
    nit_handling: z.enum(["keep", "collapse", "drop"]).default("collapse"),
    nit_penalty_factor: z.number().min(0).max(1).default(0.5),
    nit_categories: z.array(z.string()).default(["conventions"]),
    use_jev: z.enum(["auto", "off"]).default("auto"),
  })
  .refine((v) => v.min_agree <= v.voters, { message: "min_agree must be <= voters", path: ["min_agree"] });
export type Verification = z.infer<typeof VerificationSchema>;

export const RubricSchema = z
  .object({
    version: z.literal(1),
    gate: z.boolean().default(false),
    threshold: z.number().min(0).max(100).default(80),
    max_diff_bytes: z.number().positive().default(100_000),
    max_lines: z.number().positive().default(500),
    severity_penalties: SeverityPenaltiesSchema.default({ minor: 3, major: 8, critical: 20 }),
    volume_scaling: VolumeScalingSchema.default(DEFAULT_VOLUME_SCALING),
    rereview: RereviewSchema.default({}),
    verification: VerificationSchema.default({}),
    categories: z.array(CategorySchema).min(1),
  })
  .superRefine((rubric, ctx) => {
    const sum = rubric.categories.reduce((total, c) => total + c.weight, 0);
    if (sum !== 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Rubric weights must sum to 100, got ${sum}`,
        path: ["categories"],
      });
    }

    const seen = new Set<string>();
    for (let i = 0; i < rubric.categories.length; i++) {
      const c = rubric.categories[i]!;
      if (seen.has(c.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate category name '${c.name}'`,
          path: ["categories", i, "name"],
        });
      }
      seen.add(c.name);

      if ((c.type === "deterministic" || c.type === "hybrid") && !c.source) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Category '${c.name}' has type '${c.type}' and requires a 'source'`,
          path: ["categories", i, "source"],
        });
      }

      if (c.source === "secrets") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Category '${c.name}': source 'secrets' is not supported — the secrets scan is an unconditional pre-check that runs before category scoring and always short-circuits before this source would be read, so it can only produce a constant pass-through score. Use type: llm for a narrative security review instead.`,
          path: ["categories", i, "source"],
        });
      }
    }
  });

export type Rubric = z.infer<typeof RubricSchema>;
