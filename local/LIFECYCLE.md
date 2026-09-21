# Memory lifecycle — quick reference

Backfill alone does **not** train memory. It only mines raw `human_review_comments` (no
`--with-llm` = no scores, no corrections yet). That data feeds the dashboard's comment
view — not the LLM prompt.

## Lifecycle, in order

1. **Backfill** — mined `human_review_comments` for the project's MRs. Informational only
   (dashboard shows it), not fed into the LLM prompt.

2. **Review** — this is where memory training actually starts:

   ```bash
   npx tsx --env-file=../.env cli.ts review <project-id> <mr-iid>
   ```

   Run per real MR (open or merged, doesn't auto-post unless you say yes). Prompts:
   agree w/ score? No → pick category, corrected score, reason. The reason text is
   gold — stored in the `corrections` table.

   Can run against old merged MRs from a backfill too, not just new ones — good way to
   calibrate fast without waiting for new PRs.

3. **Distill** — on demand, turns corrections into reusable insight text:

   ```bash
   npx tsx --env-file=../.env cli.ts distill --author <username> --project <project-id>
   ```

   No-op if that author has zero corrections. Run after a batch of corrections pile up
   (not after every single one — costs an LLM call).

4. **Insights auto-feed the next review** — `review` pulls that author's insights +
   recent corrections into `authorHistorySummary`, passed straight to the LLM. The loop
   closes automatically, no extra step.

## So

Raw comments alone don't train memory. Need `review` → corrections → `distill` →
insights. Backfill's mined comments are just context to eyeball in the dashboard, not
memory fuel by themselves.

## Start reviewing

Pick a few real MRs (old or new), run `review`, correct where the score's wrong, distill
after ~5-10 corrections per author.
