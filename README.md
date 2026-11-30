# Yolont

LLM pull request reviewer for **GitHub and GitLab**. Yolont reviews an MR/PR against your
team's conventions and sensitive code zones, gives it a 0–100 score, and posts one comment.
It's informational by default: it posts a score and blocks nothing unless you turn gating on.

📖 **[The full guide](docs/GUIDE.md)**: every feature, every command, and why it's called Yolont.

Two ways to run it:

- **On your machine:** the `yolont` CLI. A guided setup asks for the git host, the LLM,
  conventions, zones and weights. Then you review an open PR interactively: keep, edit or
  drop each finding before anything is posted. A local panel shows reviews, authors, memory
  and settings.
- **In CI:** a GitHub Action or a GitLab CI job posts the score on every MR/PR.

## How a review works

1. Loads the rubric, conventions and zones. A repo's `.yolont/` folder wins over your user
   settings, which win over the built-ins.
2. Takes the diff from local `git diff`, falling back to the forge API.
3. Runs `gitleaks` on the diff. A hit means the diff is never sent to an LLM and the job
   fails, whatever `gate` says.
4. Reads this pipeline's own job results (lint, tests, coverage) for the deterministic
   categories. It never re-runs your build.
5. Makes one LLM call for all LLM categories. The score is recomputed from the findings, so
   the model's own number is only advisory.
6. Posts (or edits) one comment with the score, a per-category breakdown, the top findings,
   touched zones and the author's trend.

## Quickstart: local CLI

Needs Node 22.13+ and [gitleaks](https://github.com/gitleaks/gitleaks#installing) on `PATH`.

```bash
cd ~/code/your-project     # any checkout, or anywhere and paste the repo address
npx yolont                  # no install: guided setup, then pick an open MR/PR to review
npx yolont panel            # local web panel (prints a URL with a one-time token)

npm install -g yolont       # or install it, then drop the `npx`
yolont
```

`yolont --help` lists every command. [local/README.md](local/README.md) covers the
wizard, where settings live, and the panel.

## Quickstart: GitHub Action

1. Add one LLM key as a repository secret (Settings → Secrets and variables → Actions),
   e.g. `ANTHROPIC_API_KEY`.
2. Copy [templates/yolont.github-workflow.yml](templates/yolont.github-workflow.yml) to
   `.github/workflows/yolont.yml` and set `uses:` to where this repo lives.
3. Optionally commit `.yolont/conventions.md`, `.yolont/zones.yaml` and `.yolont/rubric.yml`
   (the CLI's setup writes them for you to copy). Without them Yolont uses its built-in
   rubric and generic conventions, and zones are off.

The job token posts the comment. The workflow needs these permissions:

| Permission | Why |
|---|---|
| `contents: read` | checkout |
| `pull-requests: write` | read the PR, post inline threads |
| `issues: write` | the summary comment and the `llm-reviewed` label use the issues API |
| `actions: read` | job results (lint, tests) feed the score |

**Fork PRs:** GitHub gives `pull_request` runs from forks no secrets and a read-only token,
so Yolont skips them with a message. On a public repo that takes fork PRs, use
`on: pull_request_target` instead (commented out in the template). Yolont then reads the PR
only through the API and never runs its code. Keep the default `actions/checkout`, which
checks out your base branch, and the rubric and conventions come from your branch, not from
the PR. Very large PRs may exceed GitHub's diff API limit.

Only jobs in the same workflow are visible to the score. Put lint and tests in that
workflow and have the Yolont job `needs:` them.

## Quickstart: GitLab CI

1. Create a project or group access token: scope `api`, role Developer.
2. Add CI/CD variables (masked and protected): `GITLAB_API_TOKEN`, plus one LLM key.
3. Build and push the image from this repo's `Dockerfile` (its own `.gitlab-ci.yml` does it
   on the default branch), then include the job:

```yaml
include:
  - project: '<group>/yolont'
    ref: main
    file: 'templates/yolont.gitlab-ci.yml'
```

A group token sees the author's MRs across every project in the group, so author history
spans repos. A project token only sees that one project. Don't use a personal token.

`templates/pr-score.gitlab-ci.yml`, the `pr-score` image and `/opt/pr-score/index.js` still
work for existing pipelines.

## Tokens

| Where | Token | Minimum |
|---|---|---|
| GitHub CLI | PAT | classic `repo`, or fine-grained: Pull requests + Issues read & write, Contents + Actions read |
| GitHub Action | job token (automatic) | permissions table above |
| GitLab CLI | personal access token | `api` |
| GitLab CI | project/group access token | `api`, role Developer |

The CLI stores tokens in the OS keychain (a `0600` file where there is none). Each token is
only ever sent to the host it was saved for.

## LLM providers (CI)

Set one of these. The first one set wins:

| Variable | Notes |
|---|---|
| `ANTHROPIC_API_KEY` (+ `ANTHROPIC_MODEL`) | Claude API |
| `OPENCODE_ZEN_API_KEY` (+ `OPENCODE_ZEN_MODEL`) | free-tier gateway, key at [opencode.ai/auth](https://opencode.ai/auth) |
| `OPENCODE_ZEN_GO_API_KEY` (+ `OPENCODE_ZEN_GO_MODEL`) | second gateway |
| `OMNI_API_KEY` + `OMNI_BASE_URL` (+ `OMNI_MODEL`) | any OpenAI-compatible gateway |
| `OLLAMA_URL` (+ `OLLAMA_MODEL`) | self-hosted, fully offline |

Optional: `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY` and `MINIO_BUCKET` cache
author history. Without them, Yolont rebuilds history from its past comments.

`YOLONT_CHANGE_TYPE` sets how the change type (feature, bugfix, refactor, performance, tests, docs,
chore, ci, revert, mixed) is used, and it's shown on the comment:
- `label` (default): the review call also names the type. The review is unchanged; no extra cost.
- `steer`: the type is settled first, from the title prefix (`fix:`), branch (`feat/…`) or labels,
  else one small extra LLM call, and the review gets that type's checks (a refactor must not
  change behavior, a bug fix needs a regression test, …). Scores and weights don't change.
- `off`.

Locally the same choice is the wizard menu's **Change type**, and you confirm the suggested type
during each review.

## Rubric

`.yolont/rubric.yml` (built-in default: [.pr-reviewer/rubric.yml](.pr-reviewer/rubric.yml)):

- `threshold`: the passing score.
- `gate`: `false` (the default) only posts. Set it to `true` **and** make the CI job blocking
  (`allow_failure: false` on GitLab, a required check on GitHub) to block merges.
- Each category has a `weight` (weights sum to 100) and a `type` (`deterministic` | `llm` |
  `hybrid`). Non-LLM categories also have a `source`: `diff_size`, `secrets`, `test_report`,
  or `job:<substring>` matched against your job names.

A category whose source has no data in a run is excluded, and its weight is shared out
among the rest. The comment shows this.

## Security notes

- `gitleaks` runs before any LLM call. If it finds a secret, or can't run, the diff is not
  sent.
- Tokens and keys come from CI variables or the keychain and are never logged.
- In CI, `.yolont/` is read from the checked-out code. With `pull_request` (GitHub) or a
  GitLab MR pipeline, that's the MR's own code, so an MR can change its own rubric. If you
  gate merges, protect `.yolont/` with CODEOWNERS, or use `pull_request_target` on GitHub.
- On GitHub, only comments from a bot or a repo member count as earlier Yolont comments.
  Pasting the marker into a comment doesn't fake one.
- The local panel listens on `127.0.0.1` only and needs the per-start token. It never
  returns saved secrets.

## Development

```bash
npm ci
npm run typecheck
npm test            # vitest
npm run build       # typecheck, then bundle dist/index.js (CI) and dist/cli.js (CLI)
cd local && npx tsx cli.ts   # run the CLI from source
```

To dry-run the CI entry against a real MR, fill in a copy of `.env.example` and run
`node --env-file=<that file> dist/index.js` from inside the checkout being reviewed.

On GitLab, the local diff first fetches `CI_MERGE_REQUEST_DIFF_BASE_SHA` directly. This
needs `uploadpack.allowReachableSHA1InWant`, which is on at gitlab.com but often off on
self-hosted instances. Without it, Yolont fetches the target branch at depth 50, so the merge
base must be within that range. If the diff can't be built locally, Yolont uses the API diff.

## License

Yolont is **source-available** under the [Functional Source License 1.1 (FSL-1.1-ALv2)](LICENSE.md),
not an OSI open-source license. You may use, modify and redistribute it for any purpose
except offering a competing commercial product or service. Internal use at your company,
education and research are all fine. Two years after each version is released, that version
also becomes available under the Apache License 2.0.
