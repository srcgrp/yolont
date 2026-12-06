<p align="center">
  <img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/logo.png" alt="Yolont logo" width="160">
</p>

<h1 align="center">Yolont</h1>

**PR reviews that look twice.** An LLM reviewer for GitHub and GitLab that knows *your* team's
rules, looks harder where mistakes hurt, scores every MR/PR 0–100, and learns when you tell it
it's wrong.

✨ **New: Yolont inside your coding agent.** Claude Code, Cursor, VS Code or Codex learns your
team's rules and *your* past review mistakes **before** you open the PR.
[See it ↓](#6-new-before-the-pr-inside-your-coding-agent)

🌐 **[srcgrp.dev/yolont](https://srcgrp.dev/yolont)** · 📖 [Guide](docs/GUIDE.md) · 📦 [npm](https://www.npmjs.com/package/yolont)

```bash
cd ~/code/your-project
npx yolont
```

The first run offers to install the `yolont` command (`npm install -g`), so from then on
it's just:

```bash
yolont
```

You need Node 22.13+. No [gitleaks](https://github.com/gitleaks/gitleaks)? The wizard offers to
download the official build (checksum-verified). No config files to write: the wizard asks for
what it needs.

### TL;DR: let your AI agent set it up

No time for docs? Paste this into Claude Code, Cursor, Codex or any coding agent, inside your
project:

```text
Read Yolont's docs:
https://raw.githubusercontent.com/srcgrp/yolont/main/README.md
https://raw.githubusercontent.com/srcgrp/yolont/main/docs/GUIDE.md

Then, for the project in this directory:
1. In a few lines: what Yolont does, and whether it's useful here (git host, team size,
   stack, existing CI/review tools). Be honest if it isn't worth it.
2. If it is: check what's missing (Node 22.13+, gitleaks) and list the exact steps.
   Ask me before installing anything.
3. Setup needs my tokens and API keys. Don't ask me to paste them here: tell me to run
   `npx yolont` in my own terminal, and what to pick in each wizard step.
4. Explain daily use: reviewing a PR, the panel, CI, and connecting you to `yolont mcp`
   (the wizard's "Connect your coding agent" item) so you can run /yolont-check before I open a PR.
```

*(YOLO + n't = **yolont**: you only live once, so don't merge like it.
[The long story](docs/GUIDE.md#0-why-yolont).)*

---

## What it looks like

### 1. The wizard sets you up

<p align="center"><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/01-wizard.png" alt="The yolont wizard menu" width="640"></p>

On the first run it walks you through: **git host + token** (checked against the project),
**LLM** (a real test call before anything is saved), **conventions** (drafted from your repo,
and you approve them), **zones** and **weights** (optional). After that, plain `yolont`
goes straight to this menu.

### 2. It reviews

```
◇  Anything specific to emphasize for this review?
│  the retry logic in the payment client

Score: 74/100 (fail vs threshold 80)
  conventions           85/100  ok
    - [minor] src/pay/client.ts:12 Imports from '../../lib' — conventions say use the '@/lib' alias
  maintainability       70/100  ok
    - [major] src/pay/retry.ts:41 Retries a non-idempotent POST; a timeout can charge the card twice
        suggestion: send an Idempotency-Key header, or retry only on connection errors
  ai_authenticity       80/100  ok
    - [minor] src/pay/retry.ts:8 try/catch around a pure function that can't throw
  security             100/100  ok
  pr_hygiene            90/100  ok

Zones touched:
  [red] payments — impact high: retry change runs on every checkout
    src/pay/retry.ts, src/pay/client.ts
```

gitleaks scans the diff first. If it finds a secret, nothing is sent to the LLM.

### 3. You get the last word

```
◆  Agree with the computed score (74/100)?
│  No
◆  Which should be corrected?
│  ◼ ai_authenticity (80/100)
◆  [ai_authenticity] Corrected score (was 80, Enter to keep)
│  95
◆  [ai_authenticity] Why? (becomes memory context for future reviews of this author)
│  The try/catch is our logging convention for this module, it's intentional.
◆  Post this score as a comment on PR #42?
│  Yes
```

That "why" is remembered. Corrections go into this author's next reviews, and
`yolont distill` turns a batch of them into lasting lessons. Nothing is posted unless you say
yes.

### 4. The comment on the PR

> ## 🟡 PR Score: 77 / 100
> **Type:** Bug fix (title prefix "fix:")
>
> | Category | Score | Weight | Status |
> |---|---|---|---|
> | conventions | 85/100 | 30% | ok |
> | maintainability | 70/100 | 30% | ok |
> | ai_authenticity | 95/100 | 20% | ok |
> | security | 100/100 | 12% | ok |
> | pr_hygiene | 90/100 | 8% | ok |
>
> ### Top findings
> - **major** `src/pay/retry.ts:41`: Retries a non-idempotent POST; a timeout can charge the card twice
>
> ### Author trend
> Last 5 score(s): 68, 71, 75, 74, 77.

Findings with a file and line also go up as inline threads, so the author can reply right on
the code. Later runs edit this comment instead of adding new ones.

### 5. The panel

```bash
yolont panel     # → http://127.0.0.1:4173/?token=…   (local only, new token every start)
```

All your reviews, per-author trends, memory, findings, a conventions editor, and weight sliders
that replay your last 20 reviews with the new weights before you save.

<p align="center"><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/02-panel-authors.png" alt="Authors: score trends and projected next score per author" width="860"></p>

<table>
  <tr>
    <td width="50%"><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/04-panel-review-detail.png" alt="Review detail: findings, votes, zones and corrections"><br><sub><b>Review detail.</b> Findings with replies, confirm or mark false positive, tags, zones, corrections.</sub></td>
    <td width="50%"><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/03-panel-author-detail.png" alt="Author detail: score history, insights and corrections"><br><sub><b>Author detail.</b> Score history and projection, distilled insights, corrections.</sub></td>
  </tr>
  <tr>
    <td><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/05-panel-zones.png" alt="Zones: where PRs land and the red-zone log"><br><sub><b>Zones.</b> Where PRs land, ranked danger zones, red-zone log you can vote on.</sub></td>
    <td><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/06-panel-scoring-replay.png" alt="Scoring: weight sliders replaying recent reviews"><br><sub><b>Scoring.</b> Move the weights, see which past reviews would flip pass/fail.</sub></td>
  </tr>
</table>

<p align="center"><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/07-panel-reviews-light.png" alt="Review history in light mode" width="860"><br><sub>Light mode too.</sub></p>

### 6. New: before the PR, inside your coding agent

The review catches mistakes after you push. **`yolont mcp`** stops them while you code: an MCP
server that hands your coding agent the same playbook the reviewer uses.

```
> /yolont-check

● yolont_check_my_changes  (fix/retry vs origin/main)

  ## Secrets: ✓ none found
  ## Size: ✓ 84 changed lines (guideline: 400)
  ## Change type: Bug fix (branch fix/…)
     A bug fix needs a regression test that fails without it.
  ## Zones you touched
     [red] payments: charges cards
       watch for: retries of non-idempotent calls
  ## Your past review lessons (you)
     - You've retried POSTs without an idempotency key twice before.

● Found 2 issues: no regression test, POST retried without Idempotency-Key. Fixing…
● yolont_check_my_changes → all clear ✓
```

- **Team conventions + risky zones** while you write (`yolont_guidelines`), and a **pre-PR
  checklist** of your branch (`yolont_check_my_changes`): committed, staged and unstaged work.
- **Your own memory.** Lessons from past reviews of *your* PRs, so you stop repeating them.
  Never your colleagues'.
- **Your agent's model does the checking.** Yolont makes no LLM call, keeps no score, stores and
  posts nothing. Read-only tools, stdio only, and a local gitleaks scan before you push.
- **One click to connect:** `yolont` → **Connect your coding agent** registers it in Claude Code
  or VS Code (or prints the snippet for Cursor, Codex and others). Then type `/yolont-check`.

[How it works →](docs/GUIDE.md#before-the-pr-in-your-coding-agent-mcp)

---

## Why use it

- **Your rules, not generic advice.** Conventions are drafted from your own repo, edited by
  you, and checked rule by rule, including where files live.
- **Looks harder where it hurts.** Zones mark what runs on every request or can't be undone
  (middleware, migrations, root layouts), and the review gets extra checks for those parts.
- **The score is math, not vibes.** It's recomputed from the findings and scaled to the
  change's size, so the LLM can't wave a PR through.
- **It learns.** Corrections become memory per author and per project. Share that memory with
  your team through a git repo, using merge requests, and CI reviews use it too.
- **It knows a refactor from a feature.** A refactor that changes behavior gets flagged. A bug
  fix without a regression test gets asked for one.
- **Re-reviews converge.** On each push it tags findings new, still open or fixed instead of
  repeating itself, doesn't blame the author for code the PR didn't touch, and can cap the
  rounds so a coding agent can't loop all night.
- **Double-checks its findings.** Optionally, a second pass drops findings it can't confirm in
  the diff and folds style nits away, so a false alarm doesn't cost the author points.
- **Says how many humans a PR needs.** Risk tiers come from what the PR changes (red zones, CI
  files, migrations, size), never from its title or author, and the comment recommends 0, 1 or 2
  approvals for your branch protection to enforce. Optionally, low-risk PRs get a cheaper quick
  review.
- **Coaches before it grades.** Inside your coding agent (MCP), the same rules, zones and your
  past lessons guide the code before the PR exists, so the review has less to find.
- **Fails closed.** No gitleaks, no LLM call. Tokens are only ever sent to their own host.
  No telemetry (just an opt-out npm version check).

---

## In CI (2 minutes)

**GitHub Actions**: add an `ANTHROPIC_API_KEY` secret, then
[`templates/yolont.github-workflow.yml`](templates/yolont.github-workflow.yml) →
`.github/workflows/yolont.yml`:

```yaml
permissions: { contents: read, pull-requests: write, issues: write, actions: read }
jobs:
  yolont:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: srcgrp/yolont@main          # pin a tag or sha
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

**GitLab CI**: add `GITLAB_API_TOKEN` (project/group token, `api`) and one LLM key as CI/CD
variables, build the image from this repo's `Dockerfile`, then:

```yaml
include:
  - project: '<group>/yolont'
    ref: main
    file: 'templates/yolont.gitlab-ci.yml'
```

It's informational by default: it posts a score and blocks nothing until you
[turn on gating](docs/GUIDE.md#gating). Fork PRs, permissions and self-hosted GitLab are covered
in the guide: [GitHub](docs/GUIDE.md#13-ci-github-actions) · [GitLab](docs/GUIDE.md#14-ci-gitlab).

---

## Everything else

📖 **[The Yolont Guide](docs/GUIDE.md)** has the full story, and a few jokes.

| I want to… | Read |
|---|---|
| Write or generate conventions | [Conventions](docs/GUIDE.md#6-conventions) |
| Mark risky parts of the code | [Zones](docs/GUIDE.md#7-zones-where-the-dragons-live) |
| Change how the score is weighted, or block merges | [Weights and the rubric](docs/GUIDE.md#8-weights-and-the-rubric) |
| Review a refactor differently from a feature | [Change type](docs/GUIDE.md#9-change-type) |
| Teach it, and share that with my team | [Memory](docs/GUIDE.md#10-memory-yolont-learns-from-you) · [Memory repos](docs/GUIDE.md#11-memory-repos-share-it-with-your-team) |
| Use Ollama, OpenRouter or another LLM | [LLM providers](docs/GUIDE.md#15-llm-providers) |
| Know exactly what leaves my machine | [Security model](docs/GUIDE.md#17-security-model-the-paranoid-chapter) |
| See every command | [Command reference](docs/GUIDE.md#18-command-reference) |
| Get team rules and a pre-PR checklist inside Claude Code, Cursor or Codex | [In your coding agent (MCP)](docs/GUIDE.md#before-the-pr-in-your-coding-agent-mcp) |
| Fix something | [Troubleshooting](docs/GUIDE.md#20-troubleshooting--faq) |

---

## Development

```bash
git clone https://github.com/srcgrp/yolont.git && cd yolont
npm ci
npm test                       # vitest
npm run build                  # typecheck + bundle dist/index.js (CI) and dist/cli.js (CLI)
cd local && npx tsx cli.ts     # run the CLI from source
```

## License

Source-available under the [Functional Source License 1.1 (FSL-1.1-ALv2)](LICENSE.md). Use,
modify and redistribute it for anything except a competing commercial product or service.
Internal company use, education and research are all fine. Each version becomes Apache-2.0
two years after its release.
