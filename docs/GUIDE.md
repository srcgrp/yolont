# The Yolont Guide

Yolont is an LLM pull request reviewer for **GitHub and GitLab**. It reads a merge request,
checks it against *your* team's conventions and the parts of the codebase that bite, scores it
0–100, and posts one comment. Run it in a terminal, where you get the last word on every
finding, or in CI, where it comments on every MR.

Website: **[srcgrp.dev/yolont](https://srcgrp.dev/yolont)** · Code: [github.com/srcgrp/yolont](https://github.com/srcgrp/yolont) · Package: [npmjs.com/package/yolont](https://www.npmjs.com/package/yolont)

```bash
cd ~/code/your-project
npx yolont          # first run: offers to install the `yolont` command, then the wizard
yolont panel        # browse reviews, authors and memory in your browser
```

## Features at a glance

**Reviewing**

- GitHub and GitLab (self-hosted too), locally or in CI: [Reviewing a PR](#4-reviewing-a-pr), [GitHub Actions](#13-ci-github-actions), [GitLab](#14-ci-gitlab)
- Team conventions drafted from your repo, checked rule by rule: [Conventions](#6-conventions)
- Zones: extra checks for code that runs everywhere or can't be undone: [Zones](#7-zones-where-the-dragons-live)
- Change type: refactors, features and bug fixes are reviewed differently: [Change type](#9-change-type)
- Re-reviews that converge (new / still open / fixed) with a round cap: [Re-review and rounds](#re-review-and-rounds)
- Finding verification: a second pass drops unconfirmed findings and folds nits: [Finding verification](#finding-verification)
- Risk tiers: recommended human approvals and quick reviews for low risk: [Risk tiers](#risk-tiers)

**Scoring**

- A 0–100 score computed from findings, weighted and scaled to the change's size: [How the score is made](#5-how-the-score-is-made)
- Your own weights, with a replay of past reviews: [Weights and the rubric](#8-weights-and-the-rubric)
- Optional merge gating: [Gating](#gating)

**Learning and teams**

- Corrections and author replies become memory per author and project: [Memory](#10-memory-yolont-learns-from-you)
- Memory repos share it through git; each member pushes straight to `main` or uses merge requests: [Memory repos](#11-memory-repos-share-it-with-your-team)
- Findings posted as inline threads; replies and decisions sync both ways: [The panel](#12-the-panel)

**Tools**

- Setup wizard with every value checked before it's saved: [First run: the wizard](#3-first-run-the-wizard)
- Local panel: reviews, authors, findings, zones and editors for conventions, zones and scoring: [The panel](#12-the-panel)
- Coding-agent integration (MCP) with a `/yolont-check` pre-PR checklist: [In your coding agent](#before-the-pr-in-your-coding-agent-mcp)
- Any LLM, including Ollama fully offline: [LLM providers](#15-llm-providers)

**Safety**

- gitleaks before every LLM call (fails closed), tokens bound to their host, local-only panel, no telemetry: [Security model](#17-security-model-the-paranoid-chapter)

---

## Table of contents

1. [The 30-second pitch](#1-the-30-second-pitch)
2. [Install](#2-install)
3. [First run: the wizard](#3-first-run-the-wizard)
4. [Reviewing a PR](#4-reviewing-a-pr)
5. [How the score is made](#5-how-the-score-is-made)
6. [Conventions](#6-conventions)
7. [Zones: where the dragons live](#7-zones-where-the-dragons-live)
8. [Weights and the rubric](#8-weights-and-the-rubric)
9. [Change type](#9-change-type)
10. [Memory: Yolont learns from you](#10-memory-yolont-learns-from-you)
11. [Memory repos: share it with your team](#11-memory-repos-share-it-with-your-team)
12. [The panel](#12-the-panel)
13. [CI: GitHub Actions](#13-ci-github-actions)
14. [CI: GitLab](#14-ci-gitlab)
15. [LLM providers](#15-llm-providers)
16. [Where things live](#16-where-things-live)
17. [Security model (the paranoid chapter)](#17-security-model-the-paranoid-chapter)
18. [Command reference](#18-command-reference)
19. [Environment variables](#19-environment-variables)
20. [Troubleshooting & FAQ](#20-troubleshooting--faq)
21. [Glossary](#21-glossary)

[Appendix: Why "Yolont"?](#appendix-why-yolont)

---

## 1. The 30-second pitch

```
┌──────────────┐   diff    ┌──────────┐  clean?  ┌───────────┐  findings  ┌──────────┐
│  MR / PR     │ ────────▶ │ gitleaks │ ───────▶ │    LLM    │ ─────────▶ │  score   │
│ (GitHub/GL)  │           └──────────┘   yes    │ + rubric  │            │  0..100  │
└──────────────┘                │ no              │ + conv.   │            └────┬─────┘
                                ▼                 │ + zones   │                 │
                          🔴 hard stop,           │ + memory  │                 ▼
                          nothing sent            └───────────┘          one comment
                                                                        (you review it
                                                                         first, locally)
```

- **Conventions:** *your* rules, not generic best practice. Generated from your repo, edited
  by you.
- **Zones:** "this folder runs on every request, look harder here."
- **Memory:** when you correct a score and say *why*, Yolont remembers for that author and
  that project.
- **Memory repos:** share that memory with your team through a normal git repo, with merge
  requests, so nobody's opinion lands unreviewed. (Yes, the reviewer's memory gets reviewed.
  It's reviews all the way down.)

What Yolont is **not**:

- A gatekeeper by default. It posts a score and blocks nothing unless you
  [turn gating on](#gating).
- A replacement for human review. It's the colleague who reads every line *before* the human
  does, so the human can spend their attention on what matters.
- Something that phones home. No telemetry. Your diff goes only to the LLM *you* configured,
  and only after a secret scan passes. The only other services are the optional ones you
  switch on yourself (see [Optional services](#optional-services)). The wizard does ask npm
  "what's the latest yolont?" (a plain GET, nothing about you); `YOLONT_NO_UPDATE_CHECK=1` stops it.

---

## 2. Install

### Requirements

| Thing | Why | Check |
|---|---|---|
| Node **22.13+** | uses the built-in `node:sqlite` | `node -v` |
| [gitleaks](https://github.com/gitleaks/gitleaks#installing) v8+ | scans every diff before any LLM sees it | `gitleaks version` (or let the wizard install it) |
| git | local diffs, memory repos | `git --version` |
| A token for your git host | reads MRs, posts comments | see [Tokens](#tokens) |
| An LLM | does the reading | see [LLM providers](#15-llm-providers) |

No gitleaks means no LLM call. That's on purpose: *fail closed* (see
[chapter 17](#17-security-model-the-paranoid-chapter)).

gitleaks is a Go program, so `npm install` can't bring it along. If it's missing, the wizard
offers to download one pinned official release from GitHub, checks its SHA-256 against the sum
built into Yolont, and keeps it in Yolont's data dir (`~/.local/share/yolont/bin/`). Yolont uses
that copy first; a gitleaks on `PATH` works too. `YOLONT_GITLEAKS=/path/to/gitleaks` picks
another one.

### Quick install: npx, once

```bash
cd ~/code/your-project
npx yolont
```

The first time you run it through npx, Yolont asks:

```
◆  Install the `yolont` command, so next time you just type `yolont`? (npm install -g yolont@0.1.0)
│  ● Yes / ○ No
```

Say yes, and from then on it's just `yolont`, `yolont panel` and so on. It installs the same
version you just ran. It asks only once. If you say no, `npx yolont …` keeps working, and you
can install later with `npm install -g yolont`.

Your settings, tokens and reviews live in your home folder (see
[chapter 16](#16-where-things-live)), not in the npx cache, so nothing is lost when you switch
from npx to the installed command.

**Permission error during install?** npm's global folder needs admin rights on some systems.
Don't use `sudo`. Point npm at a folder you own instead
([npm's guide](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally)),
or use a Node version manager like `nvm` or `fnm`, which does this for you.

### Or install it directly

```bash
npm install -g yolont
yolont --help
npm update -g yolont        # later, to upgrade
```

The wizard shows your version in its banner and status panel. When npm has a newer one, the
menu gets an **Update to vX.Y.Z** entry: on a global install it runs the `npm install -g` for
you; from npx or a source checkout it tells you the command. `yolont --version` prints it too.

### From a checkout (contributors)

```bash
git clone https://github.com/srcgrp/yolont.git && cd yolont
npm ci
npm pack                          # builds the panel and the CLI, makes yolont-<version>.tgz
npm install -g ./yolont-*.tgz
yolont --help
```

Run `npm pack` and `npm install -g` again after pulling new code.

### From source, without installing

```bash
cd yolont/local
npm install
npx tsx cli.ts            # same as `yolont`
npx tsx cli.ts panel      # same as `yolont panel`
```

Want the command name anyway? Alias it:

```bash
echo 'alias yolont="npx --prefix ~/code/yolont/local tsx ~/code/yolont/local/cli.ts"' >> ~/.zshrc
```

### Nerd Fonts (optional, recommended)

On first run, the wizard shows a few icons and asks whether they render. If you see icons,
answer yes and the menu gets them. If you see `□ □ □`, answer no and you get clean plain
text. Nothing ever renders as tofu. Change it later with `icons: nerd` or `icons: plain` in
`config.yaml`.

Get a font at [nerdfonts.com](https://www.nerdfonts.com/) (JetBrainsMono Nerd Font is a
safe pick) and set it as your terminal font.

---

## 3. First run: the wizard

```bash
cd ~/code/your-project
yolont
```

Bare `yolont` in a terminal asks **only for what's missing**, then drops you at the main menu.
Run it inside a checkout and it reads `origin`. Run it anywhere else and it asks you to paste a
git address or an MR/PR URL.

### Keys

| Key | Does |
|---|---|
| **Esc** | back. Leaves the current step without saving it. In `yolont setup` it skips to the next step. On the main menu it exits. |
| **Ctrl-C** | quit, right now |
| **Space** / **Tab** | tick items in a multi-select list (Tab in the ones you can type to filter) |
| **type** | filters long lists |
| Backspace | only edits text, never goes "back" (hitting it by accident won't lose your work) |

### The steps

1. **Git host & token.** Yolont detects GitLab or GitHub from the address. It then shows a
   link that opens your host's token page with the right scopes already filled in, asks for
   the token, and checks it by reading the project. A token that can't see the project isn't
   saved.
2. **LLM.** Pick a provider, a model and a key. Yolont makes a **real test review call** on a
   one-line diff before saving anything, so a typo in the base URL shows up now, not halfway
   through your first real review.
3. **Memory repo.** Which shared memory this project uses, or *None* (only your own). Asked
   once per project. See [chapter 11](#11-memory-repos-share-it-with-your-team).
4. **Conventions.** Generate, start from a template, use an existing file, or write your own.
   See [chapter 6](#6-conventions).
5. **Zones** (optional). See [chapter 7](#7-zones-where-the-dragons-live). Skip it and the
   wizard remembers you skipped it.
6. **Scoring weights.** Keep the defaults, pick a preset, or set your own. See
   [chapter 8](#8-weights-and-the-rubric).

### The main menu

```
  ╭─ Yolont ─────────────────────────────────────────────╮
  │ Project      web/shop · gitlab.corp.io               │
  │ LLM          opencode · deepseek-v4.1-flash          │
  │ Memory       frontend · 2 to send                    │
  │ Change type  Label                                   │
  ╰──────────────────────────────────────────────────────╯

    Review an open MR/PR
    ✓ Git host & token
    ✓ LLM
    ✓ Conventions
    ✓ Zones
    ✓ Scoring weights
    Memory repo · frontend · 2 to send
    Change type: Label
    Risk policy: Off
    Remove saved…
    Exit
```

Every step can be revisited from here. Each one shows what's saved first and asks
*keep / change*. **Remove saved…** deletes LLM profiles (with their keys), git hosts (with their
tokens), memory repos, and old *"no memory repo"* answers. It asks before each deletion and
warns if you'd lose changes you haven't sent.

`yolont setup` walks every step in order without the menu.
`yolont setup --step llm` runs a single step.

---

## 4. Reviewing a PR

From the menu, choose **Review an open MR/PR** and pick one from the list. Or skip the menu:

```bash
yolont review https://github.com/acme/api/pull/42
yolont review https://gitlab.corp.io/web/shop/-/merge_requests/1337
yolont review <url> --focus "the retry logic in the payment client; ignore lint churn"
```

What happens:

1. **Focus (optional).** *"Anything specific to emphasize?"* Free text, for this review only.
   It goes into the prompt and is never stored as a convention. Press Enter to skip.
2. **Diff.** From local `git diff` when you're in a checkout of that project with the PR head
   checked out, otherwise from the forge API.
3. **Secret scan.** gitleaks runs. A hit stops the review, and nothing is sent anywhere.
4. **Change type.** Depending on [the mode](#9-change-type), you confirm or pick what kind of
   change this is.
5. **LLM review.** One call covers all LLM categories.
6. **You're the boss.** You see the score and every finding. *"Agree with the computed
   score?"* If not, pick the categories (or the overall score) to correct, give the score each
   one deserves, optionally fix its description, and **say why**. That "why" is what Yolont
   learns from (see [chapter 10](#10-memory-yolont-learns-from-you)).
7. **Post?** Default **no**. If yes, one summary comment goes up, plus one inline thread per
   finding that has a file and line. The author can reply right on the finding.
8. **Sync.** If the project uses a memory repo with auto-sync on, your review is sent to it.

### Crash-proof

Hit Ctrl-C or close the laptop mid-review, and nothing is lost. Run the same review again and
Yolont asks:

```
◆  A review of this commit was saved 11/29/2026, 14:02 (score 86/100)
│  ● Use the saved review   (no new LLM call)
│  ○ Review again
```

The cache holds your 3 most recent unfinished sessions, at
`~/.local/share/yolont/sessions.json`, and clears itself when a review finishes.

### What the comment looks like

```markdown
## 🟢 PR Score: 86 / 100
**Type:** Bug fix (title prefix "fix:")

| Category | Score | Weight | Status |
|---|---|---|---|
| conventions | 90/100 | 30% | ok |
| maintainability | 80/100 | 30% | ok |
| ai_authenticity | 85/100 | 20% | ok |
| security | 100/100 | 12% | ok |
| pr_hygiene | 80/100 | 8% | ok |

### Top findings
- **major** `src/pay/retry.ts:41`: retries a non-idempotent POST …

### Zones
(a Mermaid diagram of touched zones)

### Author trend
Last 5 score(s): 71, 78, 80, 84, 86. Recurring weak category: **maintainability** (avg 76/100).
```

🟢 at or above the threshold, 🟡 within 15 points of it, 🔴 below that. Yolont edits its own comment on later runs instead of piling up new ones.

### Before the PR: in your coding agent (MCP)

The review is the referee. `yolont mcp` is the coach: an MCP server that gives your coding
agent (Claude Code, Cursor, VS Code, Codex…) what this team expects *while* you write, so the
PR arrives with less to find. It makes no LLM call and needs no Yolont LLM key: your agent's own
model does the thinking. It doesn't score, store or post anything.

Easiest: `yolont` → **Connect your coding agent**. It runs the agent's own setup command
(asking first) or shows what to paste. By hand:

```bash
claude mcp add --scope user --transport stdio yolont -- yolont mcp     # Claude Code
code --add-mcp '{"name":"yolont","type":"stdio","command":"yolont","args":["mcp"]}'   # VS Code
```

Cursor, Codex and others: add a stdio MCP server with command `yolont` and args `["mcp"]` in
the agent's MCP settings.

Which project it checks: the one your agent has open (Claude Code says so with
`CLAUDE_PROJECT_DIR`, other agents through MCP "roots"), else the directory it was started in.
A tool's `repo` argument overrides both. It gives your agent:

| | What it gives |
|---|---|
| `yolont_guidelines` | the team's conventions, the zones of the files you're about to touch (why they're risky, what to watch for), and lessons from past reviews of **your** PRs |
| `yolont_check_my_changes` | a checklist for your branch: committed, staged and unstaged changes against the base. A local gitleaks scan, size, the change type's checks (a bug fix wants a regression test), zones touched, conventions, your lessons |
| `/yolont-check` (a prompt) | "check my changes, fix what fails, check again" in one command |

Why no score? Nobody needs to audit their own score, and an agent can loop until it reports
100. The real score still comes from the PR review.

What leaves your machine: Yolont sends nothing. Your agent sends the checklist (conventions,
zones, your lessons) to *its* LLM, like any other context it reads. Only your own lessons are
included, never a colleague's. "You" means the username behind your saved token for the repo's
host. If that can't be checked (VPN off, keychain unavailable to the agent), the lessons are left
out and the checklist says why.

---

## 5. How the score is made

```
final = Σ (category score × weight) / Σ weights of categories that had data
```

- **LLM categories** (`conventions`, `maintainability`, `ai_authenticity`, `security`): the
  LLM returns findings with a severity. Each severity costs points (minor −3, major −8,
  critical −20). **The model's own number is advisory only.** The score is recomputed from the
  findings, so the LLM can't wave a PR through by writing "95, looks great!".
- **Density, not count.** Penalties scale with the size of the change. One major bug in a
  30-line change hurts more than two criticals spread over 30 files. With the defaults:
  1 file / 30 lines → ×2.32, 5 files / 200 lines → ×0.68, 30 files / 600 lines → ×0.25
  (the floor). Big PRs can't hide their findings in the noise, but they don't get crushed
  either.
- **Deterministic categories** (`pr_hygiene`): computed, no LLM. A score of 100 up to
  `max_lines` (500 by default), then down linearly to 0 at twice that. Small PRs are good PRs.
- **Missing data:** if a category's source has nothing in this run (for example no test report),
  it's left out and its weight is shared among the others. The comment says so. Nothing is
  silently dropped.
- **Build broken?** Yolont reads your pipeline's job results, skips the LLM call (no point
  paying to review code that doesn't compile), and says so.

### The default categories

| Category | Weight | What it hunts |
|---|---:|---|
| `conventions` | 30 | Your `conventions.md`, rule by rule, including file paths and placement |
| `maintainability` | 30 | Readability, complexity, duplication, drift. "Will this hurt in six months?" |
| `ai_authenticity` | 20 | Raw, unedited AI output: placeholder names, comments that explain `i++`, try/catch around things that can't throw, abstractions with one implementation |
| `security` | 12 | Injection, unsafe deserialization, missing auth checks, OWASP-shaped things |
| `pr_hygiene` | 8 | Size. Purely a diff-size check, no LLM |

Yes, an AI reviewer has a category for catching unreviewed AI code. We are aware of the irony.
We have embraced it.

---

## 6. Conventions

Conventions are the heart of the review. Generic rules give generic reviews, and "consider
adding comments" helps no one. Yolont wants **your** rules: *"API handlers live in
`src/routes/<resource>/`, one per file"*, *"never import from `../../`"*, *"use `tv()` for variant
styles"*.

### Getting a conventions file

The wizard's **Conventions** step (or `yolont conventions generate`) offers:

- **Generate from the repo.** Pick the folders that best show how you work (type to filter,
  Tab to select). Untick any file you don't want sent. Yolont reads instruction files
  (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING`, `.cursorrules`), the README, lint, format and
  build configs, and a sample of source and test files.
  - It **never** reads `.env*`, keys, lockfiles, binaries or symlinks.
  - You see the full file list *before* anything is sent.
  - gitleaks scans the exact prompt, and any flagged file is dropped.
  - The LLM shows what it understood, then a draft. You edit it, save it or throw it away.
- **Start from** the closest built-in file (matched on the detected stack).
- **Use an existing file.** Paste a path or drag the file into the terminal. `~`, relative
  paths, `file://` and escaped spaces all work. It's copied in, and the original is left alone.
- **Write or paste** it in `$EDITOR`.

### The line limit

Conventions go into **every** review prompt, so they're capped at **300 lines** by default (the
draft shows `N/300`). The generator aims for about 80% of the cap. If you need more:

```yaml
# ~/.config/yolont/config.yaml
conventionsMaxLines: 500     # 20..2000
```

A longer file costs more tokens on every review, and the model pays less attention to each
rule.

### Sharing it

The file is saved to `~/.config/yolont/projects/<host>/<group>/<project>/conventions.md`.
Commit it to the repo as **`.yolont/conventions.md`** and the whole team, plus CI, uses it. A
repo file always wins over your personal copy.

---

## 7. Zones: where the dragons live

Not all code is equal. A typo in a docs page is a typo. A typo in `middleware.ts` is an
incident with a Slack channel. **Zones** tell the reviewer where to look harder.

| Level | Meaning |
|---|---|
| 🔴 **red** | Runs on every start, request or render, or is hard to undo (entry points, migrations, root layout, middleware) |
| 🟠 **amber** | Widely shared (config, public API, shared components, CI/build) |
| 🟢 **green** | Rarely runs, local blast radius |

```yaml
# .yolont/zones.yaml
zones:
  - id: migrations
    level: red
    paths: ["migrations/**", "prisma/migrations/**"]
    why: "Runs against production data and is hard to undo"
    watch_for: ["locking a large table", "no rollback path", "data loss on column drop"]
```

- **Generate:** `yolont zones generate` drafts zones from stack templates (`react-spa`,
  `nextjs`, `node-api`, plus `generic`, which applies to every stack). It keeps only globs that
  match real files and shows each zone with its file count. Then you save, edit (validated
  before saving), or skip. **Nothing is sent anywhere**: no LLM is involved.
- **Generate with the LLM** (optional, when an LLM is set up): sends the folder tree (folder
  names only, no file contents) and the project's conventions, scanned by gitleaks first, plus a
  format example (`templates/zones-example.yaml`). The LLM covers topics like bootstrap,
  providers, shell, tracking/config, routing, store, shared helpers, primitives, lazy pages and
  tests. Globs that match no real file are dropped before you save, edit or generate again.
- **See them:** `yolont zones web/shop` prints the zone map as Mermaid.
- **Import graph:** `yolont zones graph web/shop --repo .` writes `zones.graph.json`. A file
  that *imports into* a red zone gets flagged too. Commit it as `.yolont/zones.graph.json` for
  CI.
- **History:** `yolont backfill <project> --zones` matches past MRs to zones, with no LLM.

---

## 8. Weights and the rubric

The wizard's **Scoring weights** step offers:

| Preset | conventions | maintainability | ai_authenticity | security | pr_hygiene |
|---|---:|---:|---:|---:|---:|
| Conventions-first (default) | 30 | 30 | 20 | 12 | 8 |
| Balanced | 20 | 20 | 20 | 20 | 20 |
| Security-first | 20 | 20 | 15 | 35 | 10 |

**Custom** shows a running total. If yours doesn't add up to 100, Yolont offers to scale it
(largest-remainder rounding, so it always lands on exactly 100, because a rubric that sums to
99.9999 is a bug report waiting to happen).

The panel's **Scoring** tab does the same with sliders. It also replays your last 20 reviews
with the new weights and shows which ones would flip between pass and fail *before* you save.

Weights you set here are yours: they're saved in your own project folder
(`~/.config/yolont/projects/<host>/<path>/rubric.yml`), never in a memory repo, and they beat a
`rubric.yml` the memory repo already has. To give the whole team (and CI) the same weights, commit
`.yolont/rubric.yml` to the project repo; that one always wins.

### The rubric file

`.yolont/rubric.yml` (the built-in default is [`.pr-reviewer/rubric.yml`](../.pr-reviewer/rubric.yml)):

```yaml
version: 1
gate: false          # informational by default
threshold: 80        # passing score
max_lines: 500       # pr_hygiene starts dropping after this
severity_penalties: { minor: 3, major: 8, critical: 20 }
categories:
  - name: conventions
    weight: 30
    type: llm        # llm | deterministic | hybrid
    description: >
      ...this text IS the instruction to the LLM for this category...
  - name: pr_hygiene
    weight: 8
    type: deterministic
    source: diff_size   # diff_size | test_report | job:<substring of a job name>
```

Add your own categories. `type: hybrid` with `source: job:lint` mixes your lint job's result
with the LLM's opinion. A category's `description` is the prompt for that category, so write it
like you'd brief a new senior hire.

### Gating

Yolont blocks nothing until you **both** set `gate: true` and make the CI job blocking
(`allow_failure: false` on GitLab, a required status check on GitHub). Before turning it on,
read [CI and `.yolont/`](#ci-and-yolont).

### Re-review and rounds

In CI every push to a PR is a **round**. Yolont keeps the last round's findings (hidden in its
own PR comment) and uses them on the next push:

- **No repeats.** A finding that's still there is shown as _still open since round N_, not as a
  new one. The comment counts `new · still open · fixed`.
- **Pre-existing code.** A finding on a line the PR didn't change goes into a separate
  _Pre-existing code_ list and doesn't lower the score. It's worth knowing about, but it isn't
  the author's doing.
- **Same commit, no LLM.** Re-running the job on the same commit (a retried test job, say)
  re-scores with the last findings and doesn't call the LLM again.
- **A round cap**, off by default. With `max_rounds: 3`, the fourth push gets no LLM review:
  the comment keeps the last findings and says _step back and reconsider the approach_. This
  stops a coding agent and the reviewer from keeping each other busy all night. To allow one
  more round, add the `yolont-rereview` label to the PR and re-run the Yolont job, or push.
  Yolont removes the label once it's used. `YOLONT_FORCE_REREVIEW=1` lifts the cap for a run.

```yaml
rereview:
  enabled: true                  # default
  max_rounds: 3                  # default 0 = no limit
  preexisting_penalty_factor: 0  # 0..1; 0 = listed, not penalized (default)
  label: yolont-rereview
```

Set the cap in the wizard's **Scoring weights** step or the panel's **Scoring** tab, then commit
the saved `rubric.yml` as `.yolont/rubric.yml` (the limit only applies in CI). A build-broken
run, an LLM error or a skipped run doesn't use up a round. Local `yolont review` is always a
single full review.

### Risk tiers

How many humans should look at a PR? Yolont works it out from **what the PR changes**, not from
who opened it or what the title says. Each PR gets a tier, and the comment recommends that many
approvals:

```
**Risk:** 🔴 HIGH · recommend 2 human approvals · suggested depth deep
  - red zone 'payments' (src/pay/retry.ts)
  - diff 740 lines > 500
```

It's off until a policy file exists. Turn it on from the wizard (**Risk policy**) or write
`.yolont/policy.yml` yourself:

```yaml
version: 1
approvals: { low: 0, medium: 1, high: 2 }   # recommended humans per tier
always_high: [".github/workflows/**", ".gitlab-ci.yml", "**/migrations/**"]
trusted_authors: [alice, bob]               # only they can get the low tier
automation_authors: ["dependabot[bot]"]     # bots: at least automation_tier
automation_tier: medium
mode: report                                # or steer: low-risk PRs get a quick review
quick: { categories: [security, conventions] }
```

| Signal | Tier |
|---|---|
| A red zone touched, an `always_high` path, or any `.yolont/` file | high |
| An amber zone, or a CI / build file (workflows, `.gitlab-ci.yml`, Dockerfile, Makefile…) | at least medium |
| Diff over `max_lines` / over twice `max_lines` | one / two tiers up |
| Author not in `trusted_authors` | low becomes medium |
| Nothing above | low |

- **Nothing lowers a tier.** Labels, titles, branch names and trusted authors can't. A PR that
  edits `.yolont/` is always high, and a PR that touches `policy.yml` (edit, delete or move) is
  judged by the default policy, not its own: nobody can trust themselves in, zero their own
  approvals or skip their own review. Files left out of the review as generated still count.
- **With no trusted authors, nothing is low**: every PR gets at least one human.
- **Yolont only recommends.** Your branch protection or CODEOWNERS enforces.
- **`mode: report`** (the default) only shows the tier. The review, the score and the gate don't
  change.
- **`mode: steer`** also sets the review depth (`depth_by_tier`: low → quick, medium → standard,
  high → deep):

  | Depth | What the LLM reviews |
  |---|---|
  | quick | only `quick.categories` (default `security`, `conventions`); `[]` = no LLM call at all |
  | standard | the whole rubric, as today |
  | deep | the whole rubric, plus [finding verification](#finding-verification) with at least `deep.voters` (default 2) checkers |

  Categories a quick review leaves out are **not scored**, not scored 0: the weights of the rest
  are rescaled, like a missing job. So a quick score isn't directly comparable with a full one,
  and with `gate: true` the gate is decided on fewer categories. The comment says which
  categories were left out. A `quick.categories` name the rubric doesn't have is logged and the
  PR gets the full review.
- **Re-reviews and quick rounds.** A quick round can't tell whether a skipped category's findings
  were fixed, so they stay open and carry to the next round instead of being marked fixed.
- **In CI** the tier is also an output: GitHub step outputs `risk-tier`, `review-depth`,
  `required-approvals` (give the step `id: yolont` and read `steps.yolont.outputs.risk-tier`);
  GitLab dotenv variables `YOLONT_RISK_TIER`, `YOLONT_REVIEW_DEPTH`, `YOLONT_REQUIRED_APPROVALS`
  for later jobs (the template sets this up).
- **Local reviews** show the tier before the LLM call, and a posted comment carries it.
- CI reads `.yolont/policy.yml` from the PR's checkout, then the memory repo. A broken file is
  logged and the review runs without tiers.

### Finding verification

Every finding lowers the score, so a false one costs the author points. With verification on,
a second LLM pass (a **checker**) reads each finding against the diff and votes **real**,
**not real** or **nit** (real, but only style, naming or cleanup). All findings go in one call
per checker.

```yaml
# .yolont/rubric.yml
verification:
  enabled: true
  voters: 1            # checkers, 1-5: each is one more LLM call with the whole diff
  min_agree: 1         # real-or-nit votes a finding needs to count
  nit_handling: collapse   # keep (inline, tagged) | collapse (folded) | drop
  nit_penalty_factor: 0.5  # a nit costs half
  nit_categories: [conventions]  # a minor finding here is a nit without asking
  max_findings: 20     # checked, most severe first; the rest count unchecked
  max_diff_bytes: 60000    # bigger diffs skip verification (everything counts)
  use_jev: auto        # off = skip the Jev filter even with TYPESAFE_API_KEY
```

Or in the wizard: **Scoring weights → Check findings** (Off / 1 / 2 checkers). One-off:
`YOLONT_VERIFY=1` (or `0`) in CI, `yolont review <url> --verify` / `--no-verify` locally.

The comment says how many findings were dropped, folds nits into their own section, and marks a
critical the checkers disputed. A local review lists each dropped finding with the checkers'
reasons and saves them: the panel's review page shows them under "Rejected by verification", tags
nits and disputed criticals, and the Findings page filters by tier. Rejected findings stay in your
local database; they aren't shared through a memory repo.

**It leans towards keeping findings**, because a dropped finding raises the score:

- An error, a timeout or an unreadable answer counts as a "keep" vote. If no checker answers,
  every finding counts and the comment says verification was unavailable.
- A **critical** is never dropped, only marked *disputed*, and votes can't make it a nit.
- Votes can still make a major a nit, which halves its penalty (or drops it with
  `nit_handling: drop`, where nits voted away count towards the guard below).
- The checker reads the diff, and the PR author wrote the diff. If the checkers reject more than
  80% of 5+ findings (`max_drop_ratio`), that looks like a broken checker or a diff talking it
  round, so everything is kept.
- Findings on files that aren't in the diff are dropped first: the reviewer saw the same diff.
- In re-reviews, a finding dropped this round isn't counted as *fixed*.

Checkers with the same model think alike. Locally, give each checker its own model with
`verifyProfiles: [opus, local-qwen]` in `config.yaml` (saved LLM profile names; each profile's
key goes only to its own provider). In CI every checker uses the job's LLM key, with a different
reviewer persona each.

Cost: each checker sends the whole diff again, so 2 checkers is roughly 3× the input tokens of a
plain review. Turn it on for repos with `gate: true`, or only for high-risk PRs via
[risk tiers](#risk-tiers) in `steer` mode (`deep.voters` in `policy.yml`).

---

## 9. Change type

A refactor and a feature should not be reviewed the same way. A refactor that changes behavior
is a bug. A feature without tests is a future bug. Yolont knows ten kinds of change:

`feature` · `bugfix` · `refactor` · `performance` · `tests` · `docs` · `chore` · `ci` · `revert` · `mixed`

Choose a mode in the wizard menu (**Change type**), or with `YOLONT_CHANGE_TYPE` in CI:

| Mode | What it does | Cost |
|---|---|---|
| **`label`** (default) | The review call also names the type. Shown on the comment and in the panel. The review itself is unchanged. Locally you confirm it after the review. | free (same call) |
| **`steer`** | The type is settled **first**, from the title prefix (`fix:`, `refactor(api):`), the branch (`feat/…`, `dependabot/…`) or labels, otherwise one small extra LLM call. You confirm it, then the review gets that type's checks. | one small call when no hint matches |
| **`off`** | Nothing. | none |

Examples of the checks in `steer` mode:

- **refactor:** "Should not change behavior. Flag changed conditions, defaults, error handling
  or signatures. Flag tests that were edited to pass." (Those are the sneaky ones.)
- **bugfix:** "Root cause, not symptom. There should be a regression test that reproduces the
  bug."
- **performance:** "Ask for evidence. *Feels faster* is not a benchmark."
- **docs / tests / chore / ci:** a lighter review that doesn't penalize missing tests. These
  light types are **only** accepted when *every* changed file fits. A "docs" PR that also edits
  `src/auth.ts` gets `mixed`. Nice try.

Change type never changes weights or scores. It changes what the reviewer looks *for*. The
panel's **Reviews** page filters by type and shows the average score per type, so you can see
which kinds of change your team gets wrong most often.

---

## 10. Memory: Yolont learns from you

A reviewer with no memory makes the same wrong call forever. Yolont has memory, and **you**
train it.

```
  review ──▶ you disagree ──▶ correction + WHY ──┐
     ▲                                           │
     │                                           ▼
  insights in prompt  ◀──────── distill ◀── replies on findings
```

1. **Review**, and correct the score when it's wrong. *"Security 60 → 90: this endpoint is
   internal-only behind the gateway."* **The reason is what matters.** A bare number teaches
   nothing.
2. **Get replies** (optional). If you posted findings as threads and the author replied, click
   **Get latest replies** on that review's page in the panel, or run
   `yolont sync-replies <url>`. New and edited replies are collected, with no LLM cost.
   It also collects every other comment people left on the MR, outside Yolont's threads. The
   review page highlights reviewers' comments (anyone but the MR's author): they're usually what
   the review missed. **Add to memory** turns one into an insight for the author, in your words,
   so future reviews look for it. Like any insight, it's shared through your memory repo.
3. **Distill** when a batch has piled up (around 5–10 corrections per author):
   `yolont distill --author alice --project 123`. One LLM call turns corrections and replies
   into a few short **insights**. A plain "fixed it" reply teaches nothing. A reply that shows
   the flagged pattern is actually fine does.
4. **Next review:** that author's insights and recent corrections go into the prompt
   automatically.

Scoping:

- `--project` means the insight applies to that repo only. *"Uses the design system's `tv()`
  correctly"* shouldn't follow Alice into a Go service.
- Without `--project`, the insight applies to all of that author's repos. Use this for truly
  general habits like *"writes vague PR descriptions"*.

**Backfill** (`yolont backfill <project>`) mines old merged MRs' human review comments for the
panel. It doesn't train memory by itself. Only corrections do. `--with-llm` also re-scores old
MRs to give you a baseline, which costs LLM calls.

In the panel, 👍 on a finding means "correct" (an insight for that author) and 👎 means "false
positive" (a project-wide insight, and the penalty is refunded).

---

## 11. Memory repos: share it with your team

Your memory is on your laptop. Your teammates have their own. A **memory repo** is a plain git
repo where the team pools reviews, corrections, insights, conventions and zones, so the
reviewer's memory is shared by everyone.

### The rules

1. **One project, one memory repo** (or none). The frontend repos use `frontend-memory`, the
   backend repos use `backend-memory`.
2. **Repos switch, they never merge.** Point a project at another memory repo and its memory
   *switches*. Two teams' opinions never get mixed into one. That's a feature: a memory repo is
   a module you plug in, not a soup.
3. **Same host only.** A project on `gitlab.corp.io` can only use a memory repo on
   `gitlab.corp.io`. Host matching is exact, so company memory can't end up on your personal
   GitHub by accident.
4. **Merge requests, not pushes.** Your changes go to your own branch `yolont/<you>` and open
   (or update) a merge request. **Only what's merged reaches anyone's reviews.** Protect `main`.
   Yes: the reviewer's memory gets code-reviewed. Turtles all the way down. 🐢
5. **Pull-only is fine.** Teammates who can't push still get the merged memory.

### Set one up

1. Create an empty **private** repo on your git host and **protect its main branch**.
2. In the wizard: **Memory repo → Add a memory repo on `<host>`**, then paste its address. Or:

```bash
yolont source add frontend git@gitlab.corp.io:team/frontend-memory.git --name "Ada Lovelace"
yolont source use https://gitlab.corp.io/web/shop --source frontend
yolont sync
```

### Daily life

| You see | It means |
|---|---|
| `Memory repo · frontend · 3 to send` (orange) | You have local changes that haven't been sent |
| `Memory repo · frontend · 80 waiting for merge` (cyan) | Sent. The MR isn't merged yet |
| `Memory repo · frontend` | Everything you sent is merged |

- **Auto-sync:** each finished review is sent right away, and `yolont panel` syncs on start.
  Turn it off per repo with `autoSync: false` in `config.yaml`.
- **Manual:** `yolont sync` (sends and gets), `yolont sync --pull` (only gets),
  `yolont sync --source frontend` (one repo).
- **Experimented and want it gone?** `yolont sync --reset`, or **Discard my unsent changes** under
  the panel's sync button. Everything of yours the repo's `main` doesn't have is thrown away on
  this machine: unsent reviews, corrections, insights, votes and tags, and edits to conventions
  and zones. Records you changed go back to main's copy, and ones you deleted come back. Nothing
  is sent. In merge-request mode your branch is emptied too, so close its MR. It can't be undone.
- **Squash-merged?** Fine. Yolont notices, rebuilds your branch on top of `main`, and carries
  on.
- **No MRs wanted?** Wizard → **Memory repo → Sending**. It's your own choice, saved in your
  `config.yaml` (`sending: direct | review` on that repo) and never synced: you can push straight to
  `main` while a teammate sends merge requests. Straight to main means every sync, and so every
  review with `autoSync`, lands on `main` right away; a record you fix or delete later syncs the
  same way, and gitleaks still checks everything first. You need push rights on `main`; if it's
  protected, sync says so (GitLab: Settings → Repository → Protected branches).
  Members who haven't chosen follow the team's default: `review:` in the repo's
  `yolont-source.yaml` on `main` (merge requests unless it says `false`).
- **The MR** opens automatically if you've saved a token for that host. Otherwise sync prints a
  link to open it yourself.

### Switching and leaving

```bash
yolont source use <address> --source backend   # switch this project to another memory repo
yolont source stop <address>                   # back to your own memory only
yolont source rm frontend                      # forget a memory repo on this machine
yolont source rm frontend --force              #   ...even with unsent changes (they're lost)
yolont source ls                               # what's connected, and what uses what
```

### Memory repos in CI

Point the CI job at the memory repo and CI reviews use the same team memory as local ones.
**Nothing is trained**: memory is plain text records, and the relevant ones go into the prompt.

| From the memory repo (`projects/<host>/<path>/`) | In the CI review |
|---|---|
| `conventions.md`, `zones.yaml`, `zones.graph.json`, `rubric.yml` | Used when the PR repo has no `.yolont/` version (the repo's own `.yolont/` wins, same as locally) |
| Insights for this author, or for the whole team | Prompt: _Learned insights (team memory)_ |
| Corrections on this author's PRs ("scored 40, corrected to 90, because…") | Prompt, marked _weight these heavily_ |

- **Read-only.** CI never writes memory. It grows from your local reviews, corrections and
  `yolont sync`, and **only what's merged to the memory repo's `main`** reaches CI.
- **No token for Yolont.** The job clones the repo (GitHub `actions/checkout`, GitLab `git clone`
  with the job token) and passes the folder as `YOLONT_MEMORY_DIR`. A failed clone means a
  review without team memory, never a failed review.
- **Keep it private.** A memory repo holds reviews, scores and corrections with people's names.
  Public is only fine when you are the only author it reviews.
- **Files only?** `YOLONT_MEMORY_RECORDS=0` uses the conventions, zones and rubric but no
  corrections or insights, so nothing about specific people reaches CI.
- **Who can read it:** anyone who can push a branch to the code repo can edit the workflow and
  read the memory token, so they can read the memory repo (colleagues' scores included). Fork
  PRs get no secrets. Use a read-only token for that one repo, and `YOLONT_MEMORY_RECORDS=0` if
  the code repo has pushers who shouldn't see the team's memory.

Setup: [GitHub](#13-ci-github-actions) and [GitLab](#14-ci-gitlab) below.

`source rm` removes the local copy and everything that came *from* that repo. Your own reviews
stay, and the remote repo is untouched.

Before anything leaves your machine, gitleaks scans it. If gitleaks can't run, nothing is sent.

---

## 12. The panel

```bash
yolont panel            # → http://127.0.0.1:4173/?token=…
```

Or from the wizard: **Open the panel**. It keeps running after the wizard closes; Ctrl+C stops it.

The panel is a local web app that listens on `127.0.0.1` **only**. Every start prints a new
one-time token, and every API call needs it (old bookmarks get "access token needed", which is
intended).

| Page | What's there |
|---|---|
| **Reviews** | Every review, with score, author, change type, filters, and average score per type |
| **Review detail** | Findings with the authors' replies (**Get latest replies** fetches new and edited ones), 👍/👎, nearby mined human comments |
| **Findings** | All findings across reviews |
| **Authors** | Per-author trends, comment volume, history |
| **Memory** | Corrections and insights, and which repo each one belongs to |
| **Zones** | Zone maps |
| **Projects** | Open any repo by address: its git host confirms it exists and you can see it (your saved token), then it's listed. A setup checklist plus tabs: **Conventions** and **Zones** editors (create, edit, delete; a file in a memory repo is removed for the team on the next sync), **Scoring** sliders with a 20-review replay |
| **Settings** | Git hosts and LLM profiles: add, test (with latency), set as default, replace a key, remove |

At the top: a **memory repo picker** (one repo at a time, or *No memory repo (mine only)*) and a
**Sync memory repos** button that shows `N to send` or `N waiting for merge`.

**Secrets are write-only.** You can set them, but you'll never see them again: only a mask is
shown. A masked value is never accepted back as a secret.

When the GitLab environment variables are set, 👍/👎 votes on findings that were posted as
threads are mirrored as one reply per thread, edited in place, and 👎 resolves the thread.

---

## 13. CI: GitHub Actions

1. Add one LLM key as a repo secret (Settings → Secrets and variables → Actions), e.g.
   `ANTHROPIC_API_KEY`.
2. Copy [`templates/yolont.github-workflow.yml`](../templates/yolont.github-workflow.yml) to
   `.github/workflows/yolont.yml` and point `uses:` at `srcgrp/yolont`, **pinned to a tag or SHA**.
3. Optionally commit `.yolont/conventions.md`, `.yolont/zones.yaml` and `.yolont/rubric.yml`.

**Team memory (optional).** To use a [memory repo](#memory-repos-in-ci):

1. Variables tab: `YOLONT_MEMORY_REPO` = `owner/memory-repo`.
2. Private memory repo: create a fine-grained token (GitHub → Settings → Developer settings →
   Fine-grained tokens), **only that repository**, permission **Contents: Read-only**. Save it
   as the secret `YOLONT_MEMORY_TOKEN`. A public memory repo needs no token.
3. The template already has the step:

```yaml
      - uses: actions/checkout@v4          # after the code checkout
        id: memory
        if: vars.YOLONT_MEMORY_REPO != ''
        continue-on-error: true
        with:
          repository: ${{ vars.YOLONT_MEMORY_REPO }}
          token: ${{ secrets.YOLONT_MEMORY_TOKEN || github.token }}
          path: .yolont-memory
          persist-credentials: false
      - uses: srcgrp/yolont@<tag-or-sha>
        env:
          YOLONT_MEMORY_DIR: ${{ steps.memory.outcome == 'success' && '.yolont-memory' || '' }}
```

The job log says `Using the memory repo at …`. If the checkout step failed (wrong token, no access), Yolont reviews without memory and the step shows the error.

The template runs on every push to the PR (`synchronize`). Each push is a review round: see
[Re-review and rounds](#re-review-and-rounds) to cap them when coding agents push in a loop.

```yaml
permissions:
  contents: read
  pull-requests: write
  issues: write     # the summary comment and the `llm-reviewed` label use the issues API
  actions: read     # job results (lint, tests) feed the score

jobs:
  yolont:
    runs-on: ubuntu-latest
    needs: [lint, test]          # only jobs in this same workflow are visible
    steps:
      - uses: actions/checkout@v4
      - uses: srcgrp/yolont@<tag-or-sha>
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          # YOLONT_CHANGE_TYPE: steer
```

**Fork PRs:** GitHub gives fork runs no secrets, so Yolont skips them with a message. For a
public repo that accepts forks, use `pull_request_target` (commented out in the template).
Yolont then reads the PR **only through the API and never runs its code**, and the rubric and
conventions come from *your* branch, not the PR's.

---

## 14. CI: GitLab

1. Create a **project or group access token**: scope `api`, role Developer. Not a personal
   token.
2. CI/CD variables, masked and protected: `GITLAB_API_TOKEN` plus one LLM key.
3. Build the image from this repo's `Dockerfile` (its own `.gitlab-ci.yml` does it on the
   default branch), then include the template:

```yaml
include:
  - project: '<group>/yolont'
    ref: main
    file: 'templates/yolont.gitlab-ci.yml'
```

**Team memory (optional).** Set the CI/CD variable `YOLONT_MEMORY_REPO` to the memory repo's
path on the same GitLab (`team/frontend-memory`). The template clones it with the job token, so:

1. In the **memory repo**: Settings → CI/CD → Job token permissions → add this code project
   to the allowlist.
2. The person whose push runs the pipeline needs read access to the memory repo (the job token
   acts as them). If that doesn't fit, create a project access token on the memory repo (role
   Reporter, scope `read_repository`) and save it here as the masked variable
   `YOLONT_MEMORY_TOKEN` instead.

The token reaches git through a credential helper, never a URL or `.git/config`.

A **group** token sees the author's MRs across the whole group, so the author trend covers all
those repos. A project token sees only its own project.

The job is `allow_failure: true` by default. Old pipelines using
`templates/pr-score.gitlab-ci.yml` and `/opt/pr-score/index.js` still work.

Self-hosted GitLab note: the local diff fetches `CI_MERGE_REQUEST_DIFF_BASE_SHA` directly, which
needs `uploadpack.allowReachableSHA1InWant`. Without it, Yolont fetches the target branch at
depth 50 (`YOLONT_GIT_DEPTH`), and if that still fails it uses the API diff.

### CI and `.yolont/`

In CI, `.yolont/` is read from the checked-out code. In a GitLab MR pipeline or a GitHub
`pull_request` run, that's **the MR's own code**, so an MR can edit its own rubric and give
itself a 100. Harmless while Yolont is informational. **Before you gate merges**, protect
`.yolont/` with CODEOWNERS, or use `pull_request_target` on GitHub.

---

## 15. LLM providers

Locally, the wizard's LLM step offers:

| Preset | Notes |
|---|---|
| Anthropic (Claude API) | default model `claude-opus-5-5`; `claude-sonnet-5-5` is cheaper |
| OpenCode (formerly Zen) | key from opencode.ai/console |
| OpenRouter | many models, one key |
| OpenAI | |
| Other OpenAI-compatible gateway | any base URL |
| Ollama | local, offline, **no key**, your diff never leaves the machine |

You can have several profiles and switch the default. A saved key is only ever sent to **its
own** profile's provider and base URL.

In CI, set one of these. **The first one set wins:**

| Variable | Notes |
|---|---|
| `ANTHROPIC_API_KEY` (+ `ANTHROPIC_MODEL`) | Claude API |
| `OPENCODE_ZEN_API_KEY` (+ `OPENCODE_ZEN_MODEL`) | OpenCode (formerly Zen) key, from opencode.ai/console |
| `OPENCODE_ZEN_GO_API_KEY` (+ `OPENCODE_ZEN_GO_MODEL`) | OpenCode Go subscription gateway |
| `OMNI_API_KEY` + `OMNI_BASE_URL` (+ `OMNI_MODEL`) | any OpenAI-compatible gateway |
| `OLLAMA_URL` (+ `OLLAMA_MODEL`) | self-hosted, offline |

### Optional services

Both are off until you configure them:

- **Jev** (typesafe.ai) is a noise filter. With `TYPESAFE_API_KEY` set (or
  `yolont config set-secret jev`), each LLM finding is sent to Jev together with the
  relevant diff context, and findings it judges to be likely false positives are dropped. If
  Jev fails or is unreachable, every finding passes through unfiltered, so an outage can never
  raise a score. Turn it off with `JEV_DISABLED=1`.
- **MinIO / S3** caches author history between CI runs (`MINIO_*` variables). Without it,
  Yolont rebuilds history from its own past comments.

---

## 16. Where things live

| What | Where |
|---|---|
| Settings (no secrets) | `~/.config/yolont/config.yaml` |
| Secrets | OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service) |
| Secrets, no keychain | `~/.config/yolont/credentials.json` (0600), encrypted when `YOLONT_PASSPHRASE` is set |
| Per-project files | `~/.config/yolont/projects/<host>/<group>/<project>/` |
| Reviews database | `~/.local/share/yolont/yolont.db` (Windows: `%LOCALAPPDATA%\yolont`) |
| Crash-recovery cache | `~/.local/share/yolont/sessions.json` |
| Memory repo clones | `~/.local/share/yolont/sources/<name>/` |
| Team-shared, in a repo | `<repo>/.yolont/` |

**Lookup order** for conventions, zones, the rubric and `policy.yml` (the first one found wins):

1. `<checkout>/.yolont/`, but only when you're inside a checkout whose `origin` is that project
2. `~/.config/yolont/projects/<host>/<path>/`
3. the built-ins

**Settings precedence:** shell env > repo-root `.env` (read only until `config.yaml` exists) >
config.

Want to start over? Delete `yolont.db`. Want to test without touching your real setup?

```bash
YOLONT_CONFIG_DIR=/tmp/yt/config YOLONT_DATA_DIR=/tmp/yt/data YOLONT_NO_KEYCHAIN=1 yolont
```

> ⚠️ **The database holds identifiable performance data about real people**: per-author scores,
> corrections and comments. Treat it like HR data. Don't attach it to bug reports, don't commit
> it, and don't put it in a public memory repo.

### Renamed from Ethos

Yolont used to be called Ethos. Nothing gets left behind:

| Old | What happens |
|---|---|
| `~/.config/ethos`, `~/.local/share/ethos` | moved to the `yolont` folders on first run; `ethos.db` becomes `yolont.db` |
| keychain entries under `ethos` | read as a fallback, then copied over |
| `ETHOS_*` env vars | still read, as aliases of `YOLONT_*` |
| `.ethos/` in repos, `ethos-source.yaml` in memory repos | still read |
| `/opt/ethos`, `/opt/pr-score` in the image | symlinks to `/opt/yolont` |

---

## 17. Security model (the paranoid chapter)

Yolont reads other people's code and holds tokens that can comment on it. So:

- **gitleaks first, always.** Every diff and every conventions prompt is scanned before an LLM
  sees it, and so is everything a memory repo sync sends. A hit means a hard stop, whatever
  `gate` says. **If gitleaks can't run, nothing is sent.** Fail closed.
- **Tokens stay on their host.** A token saved for `gitlab.corp.io` is sent only to
  `gitlab.corp.io`. In CI, `GITLAB_API_TOKEN` goes only to `CI_SERVER_URL`'s host and
  `GITHUB_TOKEN`/`GH_TOKEN` only to github.com. An LLM key goes only to its own profile's
  provider and base URL.
- **Nothing is saved behind your back.** Tokens are saved only when you explicitly save them.
- **Never logged.** Tokens and keys don't appear in output. Memory repo URLs are shown without
  any `user:token@` part.
- **git never prompts.** Memory repo syncs run non-interactively, so a missing credential is an
  error, not a hang waiting for a password.
- **Memory doesn't leak.** A project's prompt only includes memory from its own memory repo (or
  yours). Only projects *you* bound to a repo, on that repo's host, are exported to it. What a
  memory repo's manifest claims binds nothing.
- **Memory repos in CI** are read-only, and Yolont never gets their token: the job clones them.
  Anyone who can push to the code repo can read a memory token through the workflow, so use a
  read-only, single-repo one (see [Memory repos in CI](#memory-repos-in-ci)).
- **The panel** listens on `127.0.0.1`, needs a per-start token, and never returns a saved
  secret.
- **Fork PRs are never executed.** With `pull_request_target`, Yolont reads them only through
  the API.
- **Update check.** The wizard asks `registry.npmjs.org` for yolont's latest version: a GET
  with no token, no project, no diff. Skipped in CI and with `YOLONT_NO_UPDATE_CHECK=1`.
- **Optional services leave the machine too.** Jev receives findings plus diff context, and MinIO
  receives author history, but only when you configure them (see
  [Optional services](#optional-services)).
- **Comment spoofing:** on GitHub, only comments from a bot or a repo member count as earlier
  Yolont comments. Pasting the marker into your own comment doesn't fake a history.

Found a hole? Report it privately to the maintainers, not as a public issue.

---

## 18. Command reference

```
yolont                                    guided: set up what's missing, then the menu
yolont --version                          print the installed version
yolont setup [<address>] [--step forge|llm|conventions|zones|weights]
yolont review <MR/PR URL> [--pipeline-id N] [--focus "..."] [--verify|--no-verify]
yolont sync-replies <MR/PR URL>
yolont distill [--author <user>] [--project <id>] [--host h]
yolont backfill <project-id | group/project> [--host h] [--max-mrs 1000] [--with-llm] [--zones]
yolont panel [--port 4173]                (alias: dashboard)
yolont mcp                                MCP server for coding agents (guidelines + pre-PR checklist)

yolont conventions generate|edit [<address>] [--repo <checkout>]
yolont zones generate|edit [<address>] [--repo <checkout>]
yolont zones <group/project> [--host h]                  print the zone map (Mermaid)
yolont zones graph <group/project> --repo <checkout>     write zones.graph.json

yolont source add <name> <git-url> [--name <your name>] [--host <git host>]
yolont source use <address> [--source <name>]
yolont source stop <address>
yolont source rm <name> [--force]
yolont source ls
yolont sync [--pull] [--source <name>]
yolont sync --reset [--source <name>]

yolont config [show]
yolont config import-env <path to .env>
yolont config set-secret <forge:<host> | llm:<profile> | jev>
yolont config delete-secret <name>

yolont --help
```

`--host` on `source add` is required for a local-path memory repo, and it can override an SSH
alias (`git@work:team/memory.git`), but it can't change a real https host.

---

## 19. Environment variables

| Variable | Where | Does |
|---|---|---|
| `YOLONT_CONFIG_DIR` | CLI | config dir (default `~/.config/yolont`) |
| `YOLONT_DATA_DIR` | CLI | data dir (default `~/.local/share/yolont`) |
| `YOLONT_NO_KEYCHAIN` | CLI | `1` = use the credentials file, never the OS keychain |
| `YOLONT_NO_UPDATE_CHECK` | CLI | `1` = don't ask npm for a newer version |
| `YOLONT_GITLEAKS` | CLI, CI | path to the gitleaks binary (default: Yolont's downloaded copy, then `PATH`) |
| `YOLONT_PASSPHRASE` | CLI | encrypts `credentials.json` |
| `YOLONT_CHANGE_TYPE` | CI | `label` (default), `steer` or `off` |
| `YOLONT_MEMORY_REPO` | CI | team memory repo to clone: `owner/repo` (GitHub variable) or `group/repo` (GitLab variable) |
| `YOLONT_MEMORY_TOKEN` | CI | read-only token for a private memory repo (GitHub secret; optional on GitLab, which uses the job token) |
| `YOLONT_MEMORY_DIR` | CI | the cloned memory repo folder, set by the templates ([memory in CI](#memory-repos-in-ci)) |
| `YOLONT_MEMORY_RECORDS` | CI | `0` = memory repo files only, no corrections or insights |
| `YOLONT_VERIFY` | both | `1` / `0` = turn [finding verification](#finding-verification) on or off whatever the rubric says |
| `YOLONT_FORCE_REREVIEW` | CI | `1` = review even past the round cap or on the same commit ([rounds](#re-review-and-rounds)) |
| `YOLONT_IMAGE` | GitLab CI | image to run (pin a tag) |
| `YOLONT_GIT_DEPTH` | GitLab CI | fallback fetch depth (default 50) |
| `RUBRIC_PATH`, `CONVENTIONS_PATH`, `ZONES_PATH`, `ZONES_GRAPH_PATH`, `POLICY_PATH` | CI | override the `.yolont/` paths |
| `YOLONT_OUTPUT_FILE` | GitLab CI | dotenv file for the [risk tier](#risk-tiers) variables (the template sets it) |
| `GITLAB_API_TOKEN` | GitLab CI | project or group token, `api` scope |
| `GITHUB_TOKEN` / `GH_TOKEN` | GitHub | job token or PAT |
| `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET` | CI | cache author history (otherwise rebuilt from past comments) |
| `TYPESAFE_API_KEY`, `JEV_MODEL`, `JEV_NOISE_THRESHOLD`, `JEV_DISABLED` | both | optional Jev noise filter (see [Optional services](#optional-services)) |
| LLM keys | both | see [chapter 15](#15-llm-providers) |

Every `ETHOS_*` spelling still works.

### Tokens

| Where | Token | Minimum |
|---|---|---|
| GitHub CLI | PAT | classic `repo`, or fine-grained: Pull requests + Issues read/write, Contents + Actions read |
| GitHub Action | job token (automatic) | the permissions in [chapter 13](#13-ci-github-actions) |
| GitLab CLI | personal access token | `api` |
| GitLab CI | project or group access token | `api`, role Developer |

---

## 20. Troubleshooting & FAQ

**`yolont: command not found`**
It isn't installed globally. Use `npx yolont`, or `npm install -g yolont`. See [Install](#2-install).

**How do I upgrade?**
`npm update -g yolont`. If you only use npx, `npx yolont@latest` checks for a newer version
(npx reuses its cache otherwise).

**"secret scan could not run"**
gitleaks isn't installed (or is older than v8). Run `yolont`: the wizard offers to download it.
Or install it yourself. Yolont won't send a diff it couldn't scan, and that's by design.

**The menu shows `□` instead of icons.**
Your font has no Nerd Font glyphs. Set `icons: plain` in `config.yaml`, or install a Nerd Font.

**The orange "to send" count disappeared.**
Your changes were sent. Now they say `waiting for merge` until someone merges the memory repo
MR.

**Sync says it can't open the merge request.**
No token is saved for the memory repo's host. Open the printed link by hand, or save a token
for that host in the wizard.

**"Several memory repos (…)"**
You have more than one. Add `--source <name>`.

**`source use` refuses my repo.**
The memory repo is on a different host than the project. That's rule 3, and on purpose.

**The review is "from the cache", but I changed the prompt.**
Choose **Review again** when asked.

**Conventions save refuses my file.**
It's over the line limit. Trim it, or raise `conventionsMaxLines`.

**"access token needed" in the panel.**
Use the URL from this start. The token changes every time the panel starts.

**The score looks wrong.**
Then correct it, and say why. That's how Yolont gets better. Then `distill`.

**Does Yolont train an AI model on my code?**
No. It stores short text insights in a local database and puts them in the prompt. What the LLM
provider does with requests is between you and your provider. Use Ollama if you need it fully
offline.

**Is it free?**
Yolont is. Your LLM may not be. `label` mode adds no cost, and `steer` adds at most one small
call per review.

**Can it auto-fix the code?**
No. It's a reviewer, not a committer. The fix is your job, and you keep the credit.

---

## 21. Glossary

| Term | Meaning |
|---|---|
| **Forge** | GitHub or GitLab, the place your MRs live |
| **MR / PR** | merge request / pull request, the same thing with different accents |
| **Rubric** | categories, weights and threshold: how a score is computed |
| **Conventions** | your team's rules, in one markdown file |
| **Zone** | a path glob with a risk level (red, amber, green) |
| **Correction** | you overriding a category score, with a reason |
| **Insight** | a short lesson distilled from corrections and replies |
| **Memory repo** | a git repo where a team shares reviews, memory, conventions and zones |
| **Change type** | feature, bugfix, refactor… shapes what the review checks |
| **Gate** | making a low score fail the pipeline |
| **YOLO merge** | what Yolont exists to prevent |
| **LGTM** | "Looks Good To Me". Historically, "I didn't read it". |

---

<sub>Yolont is source-available under [FSL-1.1-ALv2](../LICENSE.md): use, modify and redistribute it for anything except a
competing commercial product, and each version becomes Apache-2.0 two years after release.
Built by people who have been paged at 3am for a one-line change that "couldn't break anything".</sub>

---

## Appendix: Why "Yolont"?

Every team has That Merge. Friday, 17:58. Two thousand lines. The description says `fix`.
The reviewer scrolls straight to the bottom and types `LGTM 🚀`. That's a **YOLO merge**.

Yolont is the contraction nobody asked for:

```
YOLO + n't  →  YOLO-n't  →  yolont
```

Same pattern as *don't*, *won't*, *shan't*. It means **"not YOLO"**: *you only live once, so
don't spend it on a postmortem.*

More facts about the name, in descending order of seriousness:

- **It's a real command.** Six lowercase letters, no dashes, no capitals, nothing to
  shift-key. It sits next to `git` and `grep` and fits in.
- **It was free.** npm, PyPI, crates.io, Homebrew, and GitHub were all unclaimed. Most good
  four-letter words were taken in 2014 by packages with one star and a README that says
  `TODO`. (`nolo`, the obvious opposite of YOLO, was one of them.)
- **Pronunciation:** "yo-LONT". Rhymes with "don't". Which is the point.
- **The banner fades from cyan to magenta** because a reviewer should have some joy left too.
- **Formerly known as:** `pr-score`, then `ethos`. If you see either name in an old pipeline,
  it still works (see [Renamed from Ethos](#renamed-from-ethos)).
