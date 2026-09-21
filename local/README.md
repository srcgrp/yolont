# pr-score local

Local-only data-gathering tooling: mine a project's MR history, review MRs interactively
with human-correction capture, distill corrections into reusable memory, and browse it
all in a local backoffice. Never bundled into the CI artifact (`../src` → `../dist/index.js`)
— separate `package.json`, separate `node_modules`.

New here? See [LIFECYCLE.md](./LIFECYCLE.md) first — backfill alone doesn't train
memory; there's a specific backfill → review → distill order.

## Setup

```bash
cd local
npm install
```

Uses the same `.env` at the repo root as the CI tool (`CI_SERVER_URL`, `GITLAB_API_TOKEN`,
plus one of `ANTHROPIC_API_KEY` / `OPENCODE_ZEN_API_KEY` / `OLLAMA_URL`). Run everything
from inside `local/`:

```bash
npx tsx --env-file=../.env cli.ts <command>
```

Data lives in `local/data/pr-score.db` (SQLite via Node's built-in `node:sqlite`, not the
`better-sqlite3` npm package — that native binding segfaulted in this environment; the
built-in module has no separate native binary to mismatch). Delete the file to start over.

This file accumulates real per-author scores, corrections, and comments tied to real
GitLab usernames once you run it against a live project — it's gitignored (never
committed), but treat it as you would any file holding identifiable performance data
about colleagues.

## Commands

- **`backfill <project-id> [--max-mrs 1000] [--with-llm]`** — mines a project's merged
  MRs: real human review comments via the GitLab Discussions API (default, no LLM cost,
  resumable — rerunning skips already-mined MRs). `--with-llm` additionally re-scores
  each MR through the same pipeline as CI, for a historical baseline (costs LLM
  calls/time; the diff comes from the GitLab API, not a local checkout, so this works
  against any project you have API access to, cloned or not).

- **`review <project-id> <mr-iid> [--pipeline-id N] [--focus "..."]`** — scores one MR interactively:
  fetches the diff, runs the same deterministic checks + LLM review as CI, prints the
  result, then asks whether you agree (if not: which category, the corrected score, and
  *why* — the reason is what makes the correction reusable) and whether to post the score
  as a real MR comment (default: no — this phase is read-only unless you opt in). Local
  DB corrections/insights feed into the LLM's prompt context for that author, which is
  what actually closes the memory loop — not just data collection.

  If terminated mid-review (Ctrl-C, crash) after the score's computed but before you
  finish the agree/correct/post prompts, rerunning `review` on the same project/MR/sha
  resumes from the cached score instead of re-fetching the diff and re-running the LLM.
  Cache lives at `local/data/review-sessions.json`, capped at the 3 most recent
  in-progress sessions (oldest evicted) — a crash-recovery aid, not a review history (the
  `scores` table is that). Cleared automatically once a review finishes cleanly.

  Before fetching the diff, it also asks "Anything specific to emphasize for this
  review?" — optional, Enter to skip. Free text (e.g. "focus on the retry logic in the
  payment client, ignore unrelated lint churn") is passed straight into the LLM prompt
  alongside conventions and memory, for that one review only — not stored as a
  convention or a correction. Skip the prompt with `--focus "..."` (or `--focus ""` to
  force-skip non-interactively).

- **`distill [--author <username>] [--project <project-id>]`** — on demand (never
  automatic, to control LLM cost): turns an author's corrections into a few reusable
  insight statements, stored so future `review` runs see them. No-op for an author with
  no corrections yet. `--project` scopes both the corrections read and the resulting
  insights to that repo (see "Per-repo conventions and memory" below); omit it to distill
  across all of an author's corrections into a global (cross-repo) insight, same as before.

- **`dashboard [--port 4173]`** — starts the backoffice at `http://127.0.0.1:4173`
  (no auth — local-only). Build the frontend once first:

  ```bash
  cd backoffice/web && npm install && npm run build
  ```

## Per-repo conventions and memory

`review` and `backfill` never have a local checkout of the target project (they read
diffs via the GitLab API), so per-repo conventions can't live in the target repo the way
`src/index.ts`'s CI path does — they live here instead, in `../conventions/`:

```
conventions/
  default.md                # fallback, used when a project has no file of its own
  frontend-app.md   # matches project "frontend/app" (slugified path_with_namespace)
```

`resolveConventionsPath()` (`conventions/resolve.ts`) picks the file automatically from
the target project's `path_with_namespace` — add a new `conventions/<group-slug>-<repo-slug>.md`
for each repo you review and it's picked up with no code change. Override with
`--conventions <path>` on either command if you need to force a specific file for one run.

Memory (the `insights` table) is scoped the same way: an insight distilled with
`distill --project <id>` only surfaces in `review` runs against that project — a
example-app-specific habit (e.g. "always uses `tv()` correctly now") shouldn't leak into
a review of an author's PR on a repo with a completely different stack. Distilling
without `--project` still works and produces a global (cross-repo) insight, which is
what you want for genuinely repo-agnostic patterns (e.g. "writes vague PR descriptions").
The backoffice shows which repo (or "all repos") each correction/insight belongs to.

## What's NOT here yet

`export/exportMemory.ts` is a stub — deliberately deferred until the local data has
proven itself. See that file's docstring for the intended design (it reuses
`src/history/types.ts`'s schema directly, no new CI-side reader needed).
