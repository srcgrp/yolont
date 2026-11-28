# PR-Score

Self-hosted GitLab MR quality scorer (0-100). Runs as a single CI job on
`merge_request_event`, combines deterministic signals from your existing
pipeline with a single LLM review call, posts one comment per MR, and (if you
opt in) records per-author history for team performance review.

Informational by default — it posts a score, it does not block merges,
unless you explicitly turn on gating (see below).

## How it works

1. Loads `.ethos/rubric.yml` (legacy: `.pr-reviewer/rubric.yml`) from the repo being reviewed (weights must sum to 100).
2. Takes the MR diff from `git diff` (not the GitLab diff API, which truncates independently).
3. Runs `gitleaks` against the diff — a hit blocks the LLM call unconditionally and fails
   the job, regardless of the `gate` setting below.
4. Reads *this pipeline's own* job statuses, coverage, and test report via the GitLab API
   for `deterministic`/`hybrid` categories — it does **not** re-run your build/lint/test
   suite (that would need `npm ci`/`node_modules` on every run, defeating the point of the
   pre-bundled image on a thin runner).
5. Makes one LLM call (Claude API by default) covering all `llm`/`hybrid` categories,
   with the model's own score treated as advisory only — the real score is recomputed from
   the JSON findings it returns.
6. Posts (or edits) one MR comment with the score, per-category breakdown, top findings,
   and an author trend line.
7. Optionally caches per-author history in MinIO (`pr-score/authors/<username>.json`).
   If MinIO is absent or unreachable, it transparently falls back to rebuilding history by
   scanning the author's past MR comments via the GitLab API — MinIO is a cache, not a
   dependency.

## Setup

### 1. Access token

Create an access token (Settings > Access Tokens) with:

- Scope: `api`
- Role: Developer (enough to read MRs/pipelines and post notes)

**Token level matters for author history:** a *project* access token only sees that
project's MRs, so `listAuthorMergeRequests` (used both for the GitLab-notes history
rebuild and to seed the MinIO cache) will only ever find that one repo's history for a
given author — "performance assessment across the team's repos" silently collapses to
"performance assessment within this one repo." If you want history that spans every repo
using this template, create the token at the **group** level instead and set it as a
group-level CI/CD variable so every project inherits the same one. Either way, this
should not be a personal token tied to an individual.

### 2. CI/CD variables

Add these under Settings > CI/CD > Variables (mark API keys/tokens **masked** and **protected**):

| Variable | Required | Notes |
|---|---|---|
| `GITLAB_API_TOKEN` | yes | the access token from step 1 |
| `ANTHROPIC_API_KEY` | yes* | default LLM provider |
| `OPENCODE_ZEN_API_KEY` | no | free-tier cloud fallback if `ANTHROPIC_API_KEY` is unset — get a key at [opencode.ai/auth](https://opencode.ai/auth) |
| `OPENCODE_ZEN_MODEL` | no | defaults to `deepseek-v4-flash-free`; the free roster rotates, check [opencode.ai/zen/v1/models](https://opencode.ai/zen/v1/models) if it 404s |
| `OPENCODE_ZEN_GO_API_KEY` | no | second cloud fallback if both of the above are unset — separate gateway/key, [opencode.ai/zen/go/v1](https://opencode.ai/zen/go/v1) |
| `OPENCODE_ZEN_GO_MODEL` | no | defaults to `deepseek-v4-flash-free` |
| `OLLAMA_URL` | no | only used if none of the above is set (fully offline mode) |
| `OLLAMA_MODEL` | no | defaults to `qwen2.5-coder` |
| `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET` | no | enables the history cache; omit to always rebuild from GitLab notes |

\* one of `ANTHROPIC_API_KEY`, `OPENCODE_ZEN_API_KEY`, `OPENCODE_ZEN_GO_API_KEY`, or `OLLAMA_URL` is required.

### 3. Wire the pipeline

From another repo, `include` the template published by this project:

```yaml
include:
  - project: '<group>/ethos'
    ref: main
    file: 'templates/pr-score.gitlab-ci.yml'
```

This repo dogfoods itself via `.gitlab-ci.yml` at the root — use that as a second reference.

### 4. Add your rubric

Copy `.pr-reviewer/rubric.yml` and `CONVENTIONS.md` into the repo being reviewed as `.ethos/rubric.yml` and `.ethos/conventions.md`, and adjust:

- `threshold` — the score that counts as "passing."
- `gate` — `false` (default) posts the score without affecting pipeline status
  (`allow_failure: true` in the job template). Set to `true` **and** flip
  `allow_failure: false` in your pipeline once your team wants the threshold to actually
  block merges.
- Each category's `weight` (must sum to 100), `type` (`deterministic` | `llm` | `hybrid`),
  and `source` for non-`llm` categories (`diff_size`, `secrets`, `test_report`, or
  `job:<substring>` matched against your pipeline's own job names).

If a `deterministic`/`hybrid` category's `source` has no matching job/report in a given
pipeline run, it's scored neutral and its weight is redistributed across the remaining
categories — this is visible in the comment, never silent.

### 5. Enable branch protection (only if gating)

Once `gate: true` is set and validated: Settings > Merge requests > enable "Pipelines must
succeed", and mark the `pr-score` job as required if your GitLab tier supports required
status checks.

## Local development

```bash
npm ci
npm run typecheck
npm test          # vitest — scoring engine + rubric schema are pure/unit-tested
npm run build     # tsc --noEmit, then esbuild bundles to dist/index.js
```

To dry-run against a real MR locally: copy `.env.example` to `.env`, fill in the same
variables the CI job receives automatically (`CI_PROJECT_ID`, `CI_MERGE_REQUEST_IID`,
`CI_PIPELINE_ID`, `CI_SERVER_URL`, `CI_PROJECT_URL`, plus the CI/CD variables above),
then run from inside a checkout of the repo whose MR you're scoring (rubric/conventions
paths are read relative to `cwd`):

```bash
cp .env.example .env   # then fill in real values — never commit .env
node --env-file=.env /path/to/ethos/dist/index.js
```

`--env-file` is a native Node 20.6+ flag — no dotenv dependency needed.

**Diff retrieval fallback:** the tool first tries fetching just `CI_MERGE_REQUEST_DIFF_BASE_SHA`
directly and diffing against it — this needs the server to allow fetching by bare commit
SHA (`uploadpack.allowReachableSHA1InWant`, on by default on GitLab.com but often **off**
on self-hosted instances). If that's disabled or the variable is missing, it falls back to
fetching the target branch at depth 50 and diffing `origin/<target>...HEAD`, which needs
that depth to actually contain the real merge base. Either failure mode posts an error
comment rather than failing silently — but on self-hosted GitLab, test one real MR and
raise the fetch depth (or confirm `allowReachableSHA1InWant`) if you see the fallback
comment appear.

## Security notes

- `gitleaks` always runs before any external LLM call; a hit means the diff is never sent
  externally, and the job fails outright — independent of `gate`.
- API keys/tokens only ever come from CI/CD variables, never logged.
- MinIO credentials should be scoped to a single bucket/prefix if your infra supports it.

## Out of scope (v1)

Auto-fixing findings, non-GitLab platforms, Slack/dashboards, model fine-tuning. See the
PRD in the repo root for the original brief — not followed literally where it assumed
GitHub Actions; this repo targets GitLab CI on a single thin runner instead.

## License

Ethos is **source-available** under the [Functional Source License 1.1 (FSL-1.1-ALv2)](LICENSE.md). You may use, modify and redistribute it for any purpose except offering a competing commercial product or service: internal use at your company, education and research are all fine. Two years after each version is released, that version also becomes available under the Apache License 2.0.
