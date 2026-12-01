# Yolont CLI and panel

The `yolont` command: guided setup, interactive MR/PR review with human corrections, memory
distilled from those corrections, history mining, and a local panel. It's published as the
package's `bin` (`../dist/cli.js`, bundled from `cli.ts`). It is never part of the CI
artifact (`../src` → `../dist/index.js`).

New here? See [LIFECYCLE.md](./LIFECYCLE.md) first — backfill alone doesn't train
memory; there's a specific backfill → review → distill order.

## Setup

Install the package (see the root README), then run `yolont <command>`. From a source
checkout, `cd local && npm install && yolont <command>` does the same.

The quickest start is the guided setup. Run it inside a checkout, or anywhere, and paste an address:

```bash
yolont                 # asks only for what's missing, then a menu: review an MR/PR or revisit any step
yolont setup           # walk every step (each shows the saved value: keep / change)
yolont setup --step llm   # one step: forge | llm | conventions | zones | weights
yolont conventions generate [--repo <checkout>]   # or: conventions edit
yolont zones generate [--repo <checkout>]         # or: zones edit
```

### Memory repos (share with your team)

A memory repo is a git repo holding Yolont memory for some of your projects: reviews,
corrections, memory, conventions and zones. Each project uses one memory repo, on its own git
host, or none (only your own memory). Switching a project to another repo switches its memory;
repos never mix. Create an empty private repo and **protect its main branch**: members send
changes as merge requests, and only what's merged reaches anyone's reviews.

The wizard asks which memory repo a project uses right after its address (once; change it under
**Memory repo** in the menu). Or:

```bash
yolont source add frontend git@gitlab.corp.io:team/frontend-memory.git --name "Your Name"
yolont source use https://gitlab.corp.io/web/shop --source frontend   # only repos on that host
yolont sync          # send yours (as a merge request) + get what's merged   ·   --pull only gets
yolont source stop https://gitlab.corp.io/web/shop                    # back to your own memory
```

Sending pushes your own branch `yolont/<you>` and opens or updates its merge request with your
saved token for that host (or prints a link). gitleaks checks everything first. A review of a
project with a memory repo is sent right after it ends; `yolont panel` syncs on start, shows one
memory repo at a time, and has a **Sync memory repos** button. Turn the automatic part off per repo
with `autoSync: false` in `config.yaml`; a solo repo can skip merge requests with `review: false`
in its `yolont-source.yaml`.

Keys: **Esc** = back (leaves the current step without saving it and returns to the menu; in `setup` it skips to the next step; Esc on the menu exits), **Ctrl-C** = quit. Backspace only edits text.

The steps:
- **Forge:** git address or MR/PR URL (defaults to `origin`). Yolont detects GitLab or GitHub, then asks for a token (with a link to create one) and checks it against the project.
- **LLM:** a provider (Anthropic, OpenCode (formerly Zen), OpenRouter, OpenAI, any OpenAI-compatible gateway, Ollama), a model and a key. A real test review call checks it before anything is saved.
- **Conventions:** if the project has no `conventions.md`, pick one of:
  - **Generate:** from this checkout (`git ls-files`), or from the forge API when there's no checkout. First pick the folders that show your conventions best (type to filter, Tab to select; none = sample the whole repo), then untick any file you don't want sent. Yolont reads instruction files (AGENTS.md, CLAUDE.md, CONTRIBUTING, .cursorrules), the README, lint/format/build configs and a spread of source and test samples. It never reads `.env*`, keys, lockfiles, binaries or symlinks. You see the file list before anything is sent. gitleaks scans the exact prompt and drops any flagged file; if gitleaks can't run, you're asked (default: don't send). The LLM then shows a summary of what it understood and a draft.
  - **Start from** the closest existing conventions file (matched on the detected stack).
  - **Use an existing file:** paste its path or drag the file into the terminal (`~`, relative paths, `file://` URLs, quotes and escaped spaces all work). It's copied in; the original isn't changed.
  - **Write or paste** it in `$EDITOR`.

  The draft shows its line count (`N/300`). Save refuses anything over 300 lines (they go into every review prompt); change it with `conventionsMaxLines` in `config.yaml`. The file goes to `~/.config/yolont/projects/<host>/<path>/conventions.md`. Commit it as `.yolont/conventions.md` to share it; a repo file always wins.
- **Zones** (optional): parts of the project where a mistake costs more (red = runs on every start/request/render or is hard to undo, amber = widely shared, green = rarely runs). Yolont drafts them from a stack template (`react-spa`, `nextjs`, `node-api`, plus `generic` for every stack), keeping only globs that match real files. You see each zone with its file count, then save, edit in `$EDITOR` (validated before saving), or skip. A skip is remembered. Nothing is sent anywhere.
- **Weights:** keep the defaults, a preset (Conventions-first, Balanced, Security-first) or custom. Custom shows the running total, and a total other than 100 can be scaled to 100. The result is saved as the project's own `rubric.yml` in `~/.config/yolont/projects/<host>/<path>/`.

Git host, token and LLM settings live in `~/.config/yolont/config.yaml` (no secrets) plus
the OS keychain (macOS Keychain / Windows Credential Manager / Linux Secret Service).
Without a keychain (headless Linux, WSL) secrets go to `~/.config/yolont/credentials.json`
(0600), encrypted when `YOLONT_PASSPHRASE` is set.

```bash
yolont config import-env          # one-time: move an existing repo-root .env in
yolont config show                # what's configured, secrets masked
yolont config set-secret forge:gitlab.com   # or llm:<profile>, jev
```

Precedence: shell env > repo-root `.env` (only read until `config.yaml` exists) > config.

Data lives in `~/.local/share/yolont/yolont.db` (`%LOCALAPPDATA%\yolont` on Windows,
`YOLONT_DATA_DIR` overrides) — SQLite via Node's built-in `node:sqlite`, not the
`better-sqlite3` npm package (that native binding segfaulted in this environment; the
built-in module has no separate native binary to mismatch). Delete the file to start over.
Nothing is written to the install dir; on first run, pre-Yolont data from `local/data/`,
`conventions/<slug>.md` and `zones/<slug>.*` is copied (not moved) to the user dirs.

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

- **`review <MR/PR URL> [--pipeline-id N] [--focus "..."]`** — scores one GitLab MR or GitHub PR interactively
  (`review <project-id> <mr-iid>` still works on the default host). The host comes from the URL; its token
  from `config set-secret forge:<host>` (or `GITHUB_TOKEN` for GitHub). Local `git diff` is used only when cwd is
  a checkout of that project with the PR head checked out, else the forge API. Then it
  fetches the diff, runs the same deterministic checks + LLM review as CI, prints the
  result, then asks whether you agree (if not: which category, the corrected score, and
  *why* — the reason is what makes the correction reusable) and whether to post the score
  as a real MR comment (default: no — this phase is read-only unless you opt in). Local
  DB corrections/insights feed into the LLM's prompt context for that author, which is
  what actually closes the memory loop — not just data collection.

  If terminated mid-review (Ctrl-C, crash) after the score's computed but before you
  finish the agree/correct/post prompts, rerunning `review` on the same project/MR/sha
  resumes from the cached score instead of re-fetching the diff and re-running the LLM.
  Cache lives at `~/.local/share/yolont/sessions.json`, capped at the 3 most recent
  in-progress sessions (oldest evicted) — a crash-recovery aid, not a review history (the
  `scores` table is that). Cleared automatically once a review finishes cleanly.

  Before fetching the diff, it also asks "Anything specific to emphasize for this
  review?" — optional, Enter to skip. Free text (e.g. "focus on the retry logic in the
  payment client, ignore unrelated lint churn") is passed straight into the LLM prompt
  alongside conventions and memory, for that one review only — not stored as a
  convention or a correction. Skip the prompt with `--focus "..."` (or `--focus ""` to
  force-skip non-interactively).

  If a project has no conventions of its own (see below), it asks you to pick one of the
  built-in files in `../conventions/` instead of silently falling back to `default.md`.

  On posting, each finding with a `file`/`line` also goes up as its own inline GitLab
  discussion thread (separate from the aggregate score comment) — the contributor can
  reply directly on that specific finding. The mapping is recorded in the local DB
  (`finding_discussions` table) so `sync-replies` can find it again later.

- **`sync-replies <MR/PR URL>`** (or the panel review page's **Get latest replies** button) — pulls contributor replies, new and edited, off the finding
  threads a prior `review` posted, into the local DB (`finding_responses` table).
  Read+DB only, no LLM cost, safe to rerun (already-synced replies are skipped). Errors
  if the MR has no tracked finding threads yet (run `review` and post first).

- **`distill [--author <username>] [--project <project-id>]`** — on demand (never
  automatic, to control LLM cost): turns an author's corrections *and* finding replies
  (from `sync-replies`) into a few reusable insight statements, stored so future `review`
  runs see them. A correction is the reviewer overriding a wrong score; a finding reply
  is the contributor explaining or pushing back on one specific flagged issue — the LLM
  is prompted to only bank an insight from a reply when it shows the flagged pattern is
  actually acceptable, not from a plain "fixed" acknowledgement. No-op for an author with
  neither yet. `--project` scopes the read and the resulting insights to that repo (see
  "Per-repo conventions and memory" below); omit it to distill across all of an author's
  corrections/replies into a global (cross-repo) insight, same as before.

- **`panel [--port 4173]`** (alias `dashboard`) — starts the panel on `127.0.0.1` only and prints
  `http://127.0.0.1:4173/?token=…`. Open that URL: the token changes on every start and every API
  call needs it (old bookmarks get "access token needed"). Besides the review data, the panel has:
  - **Settings:** git hosts (add by address, test, replace or remove a token) and LLM profiles (add, test with latency, make default, replace key, remove). Secrets can be written but are never shown again, only masked.
  - **Projects:** a setup checklist (git host, LLM, conventions, zones, weights) plus tabs:
    - **Conventions:** an editor with an `N/300` line count (`conventionsMaxLines`). "Generate from repo" first lists the files to send; you untick what you don't want sent. The server re-checks that list and runs gitleaks before anything leaves. "Suggest closest" is there too.
    - **Zones:** a YAML editor, "Generate from template" and "No zones".
    - **Scoring:** a slider per category with a stacked share bar, a pass-threshold slider and presets. A live replay of the last 20 reviews shows old vs. new score and pass/fail flips before you save.

  Build the frontend once first:

  ```bash
  cd backoffice/web && npm install && npm run build
  ```

  Each finding shows its GitLab thread (replies synced by `sync-replies`) plus nearby mined
  comments. 👍 = finding correct (author-scoped insight); 👎 = false positive (project-wide
  insight, refunds the severity penalty if the score box is left blank). With
  `CI_SERVER_URL`/`GITLAB_API_TOKEN` set, votes and tags on findings that were posted as
  threads are mirrored as one reply per thread, edited in place; 👎 resolves the thread.
  Posting is on by default for open MRs, opt-in for merged ones.

## Per-project config and memory

Each project's conventions, zones and rubric are looked up in this order, first hit wins:

1. `<checkout>/.yolont/` — only when you run Yolont from inside a checkout whose `origin` is
   that same project. This is the team-shared, committed copy, and what CI reads.
2. `~/.config/yolont/projects/<host>/<group>/<project>/` (`YOLONT_CONFIG_DIR` overrides).
3. Built-ins in the install dir: `.pr-reviewer/rubric.yml`; for conventions, a picker over
   `../conventions/*.md`. No zones = no zone section.

```
.yolont/  or  ~/.config/yolont/projects/git.example.com/frontend/app/
  conventions.md
  zones.yaml
  zones.graph.json   # written by `yolont zones graph`
  rubric.yml         # optional per-project weights/threshold
```

Override with `--conventions <path>` on either command to force a file for one run.

Memory (the `insights` table) is scoped the same way: an insight distilled with
`distill --project <id>` only surfaces in `review` runs against that project — a
repo-specific habit (e.g. "always uses the design-system `tv()` helper correctly now") shouldn't leak into
a review of an author's PR on a repo with a completely different stack. Distilling
without `--project` still works and produces a global (cross-repo) insight, which is
what you want for genuinely repo-agnostic patterns (e.g. "writes vague PR descriptions").
The backoffice shows which repo (or "all repos") each correction/insight belongs to.

## What's NOT here yet

`export/exportMemory.ts` is a stub — deliberately deferred until the local data has
proven itself. See that file's docstring for the intended design (it reuses
`src/history/types.ts`'s schema directly, no new CI-side reader needed).
