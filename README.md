<p align="center">
  <img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/logo.png" alt="Yolont logo" width="140">
</p>

<h1 align="center">Yolont</h1>

<p align="center"><b>An LLM pull request reviewer for GitHub and GitLab that knows your team's rules.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/yolont"><img src="https://img.shields.io/npm/v/yolont?color=cb3837" alt="npm version"></a>
  <a href="https://github.com/srcgrp/yolont/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/srcgrp/yolont/ci.yml?branch=main&label=CI" alt="CI status"></a>
  <img src="https://img.shields.io/node/v/yolont" alt="Node version">
  <a href="https://github.com/srcgrp/yolont/blob/main/LICENSE.md"><img src="https://img.shields.io/badge/license-FSL--1.1--ALv2-blue" alt="License: FSL-1.1-ALv2"></a>
</p>

<p align="center">
  <a href="https://srcgrp.dev/yolont">Website</a> ·
  <a href="https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md">Guide</a> ·
  <a href="https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#18-command-reference">Commands</a> ·
  <a href="https://github.com/srcgrp/yolont/issues">Issues</a>
</p>

Yolont reviews a merge request against **your** conventions, looks harder at the code that can
hurt you, and scores it 0–100 from its findings. Run it in your terminal, where you get the last
word on every finding, or in CI, where it comments on every PR. When you correct it, it
remembers, and it can share that memory with your team.

```bash
npx yolont
```

---

## Features

**Reviewing**

- **GitHub and GitLab**, including self-hosted GitLab. Run it locally or in CI.
- **Team conventions**, drafted from your own repo and approved by you. Each rule is checked, including where files belong.
- **Zones** mark code that runs on every request or can't be undone (middleware, migrations, payments), so it gets extra checks.
- **Change type** awareness: a refactor that changes behaviour is flagged, and a bug fix without a regression test gets asked for one.
- **Reviewer focus**: tell it what to look at first ("the retry logic in the payment client").
- **Re-reviews converge**: each push marks findings new, still open or fixed instead of repeating them, and the number of rounds can be capped.
- **Finding verification** (optional): a second pass drops findings it can't confirm in the diff and folds style nits into their own section at a lower penalty.
- **Risk tiers** (optional): low, medium or high, judged from what the PR changes, with a recommended number of human approvals and a cheaper quick review for low-risk PRs.

**Scoring**

- **A 0–100 score computed from the findings**, weighted by category and scaled to the size of the change. The LLM can't simply hand out a number.
- **Your own weights**: pick a preset or set sliders, and see which past reviews would flip pass/fail before you save.
- **Optional gating**: informational by default; block merges below a threshold when you're ready.

**Learning**

- **You get the last word**: correct a score and say why, and it becomes memory for that author and project.
- **Replies count**: the author's answers on finding threads are pulled back and feed the same memory.
- **Distilled insights**: `yolont distill` turns a batch of corrections and replies into short lessons used in later reviews.
- **History backfill**: mine past merged MRs for human review comments and zone hits.

**Teams**

- **Memory repos**: share reviews, corrections, insights, conventions and zones through a plain git repo, and CI uses them too.
- **Your choice of flow**: each member sends changes straight to `main` or through merge requests. gitleaks checks everything before it leaves.
- **Inline threads**: findings are posted on the exact line, replies are synced back, and your confirm/withdraw decisions are posted to the thread.

**Tools**

- **Setup wizard**: git host, LLM, conventions, zones and weights, each checked before it's saved.
- **Local panel**: reviews, author trends, findings with votes and tags, thread replies, zones, and editors for conventions, zones and scoring.
- **Coding-agent integration (MCP)**: Claude Code, Cursor, VS Code or Codex get your conventions, risky zones and your own past lessons, plus a `/yolont-check` pre-PR checklist.
- **Any LLM**: Anthropic, OpenAI, OpenRouter, OpenCode, any OpenAI-compatible gateway, or Ollama fully offline.
- **CI outputs**: risk tier, review depth and required approvals as GitHub Action outputs or GitLab dotenv variables.

**Safety**

- **Fails closed**: gitleaks scans every diff first. A secret, or no scanner, means nothing is sent to the LLM.
- **Tokens stay with their host**: a token is only ever sent to the host it was saved for; a saved LLM key only to its own provider.
- **Local-only panel**: listens on `127.0.0.1`, with a new access token on every start.
- **No telemetry**, apart from an opt-out npm version check.

---

## Quick start

**Requirements:** Node.js 22.13 or later. [gitleaks](https://github.com/gitleaks/gitleaks) is
needed for scanning; the wizard can download the official, checksum-verified build for you.

```bash
cd ~/code/your-project
npx yolont            # first run: offers to install the `yolont` command, then starts the wizard
```

Or install it globally:

```bash
npm install -g yolont
yolont
```

The wizard asks for a git host token, an LLM, and your conventions. After that, plain `yolont`
opens the main menu.

## Usage

```bash
yolont                                   # menu: review a PR, set up, memory, panel, coding agent
yolont review <MR/PR URL>                # review one merge request
yolont review <MR/PR URL> --verify       # …with the second-pass finding check
yolont panel                             # local web panel → http://127.0.0.1:4173/?token=…
yolont sync                              # send and get team memory
yolont distill --author <name>           # turn corrections and replies into insights
yolont mcp                               # MCP server for your coding agent
```

A local review ends with your decision: agree with the score or correct it (and say why), then
choose whether to post the comment. Nothing is posted without a yes.

## CI

**GitHub Actions.** Add an `ANTHROPIC_API_KEY` secret (or another
[provider's key](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#15-llm-providers)), then add a
workflow (full version: [`templates/yolont.github-workflow.yml`](https://github.com/srcgrp/yolont/blob/main/templates/yolont.github-workflow.yml)):

```yaml
# .github/workflows/yolont.yml
on: pull_request
permissions: { contents: read, pull-requests: write, issues: write, actions: read }
jobs:
  yolont:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: srcgrp/yolont@main          # pin a release tag or commit SHA
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

**GitLab CI.** Add `GITLAB_API_TOKEN` (`api` scope) and one LLM key as CI/CD variables, then
include the template:

```yaml
include:
  - project: '<group>/yolont'
    ref: main
    file: 'templates/yolont.gitlab-ci.yml'
```

Forks, permissions, self-hosted GitLab and gating:
[GitHub guide](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#13-ci-github-actions) ·
[GitLab guide](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#14-ci-gitlab).

## Documentation

The **[Yolont Guide](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md)** covers everything in depth.

| Topic | Guide |
|---|---|
| Install and the setup wizard | [Install](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#2-install) · [Wizard](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#3-first-run-the-wizard) |
| How a review and the score work | [Reviewing](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#4-reviewing-a-pr) · [Score](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#5-how-the-score-is-made) |
| Conventions and zones | [Conventions](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#6-conventions) · [Zones](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#7-zones-where-the-dragons-live) |
| Weights, gating, re-reviews, risk tiers, verification | [Weights and the rubric](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#8-weights-and-the-rubric) |
| Memory and sharing it with a team | [Memory](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#10-memory-yolont-learns-from-you) · [Memory repos](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#11-memory-repos-share-it-with-your-team) |
| Coding-agent integration | [MCP](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#before-the-pr-in-your-coding-agent-mcp) |
| What leaves your machine | [Security model](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#17-security-model-the-paranoid-chapter) |
| Every command and variable | [Commands](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#18-command-reference) · [Environment](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#19-environment-variables) |
| Problems | [Troubleshooting & FAQ](https://github.com/srcgrp/yolont/blob/main/docs/GUIDE.md#20-troubleshooting--faq) |

**Set up with your coding agent.** Paste this into Claude Code, Cursor or Codex inside your
project, and it will check whether Yolont fits and walk you through setup:

```text
Read https://raw.githubusercontent.com/srcgrp/yolont/main/README.md and
https://raw.githubusercontent.com/srcgrp/yolont/main/docs/GUIDE.md. For this project: say in a few
lines whether Yolont is useful here and why; list what's missing (Node 22.13+, gitleaks) and ask
before installing anything; never ask me to paste tokens or API keys here, tell me what to pick
when I run `npx yolont` myself; then explain daily use and how to connect you with `yolont mcp`.
```

## Development

```bash
git clone https://github.com/srcgrp/yolont.git && cd yolont
npm ci
npm test                       # vitest
npm run build                  # typecheck + bundle (CI action and CLI)
cd local && npx tsx cli.ts     # run the CLI from source
```

Bug reports and pull requests are welcome on [GitHub](https://github.com/srcgrp/yolont/issues).

## License

Source-available under the [Functional Source License 1.1 (FSL-1.1-ALv2)](https://github.com/srcgrp/yolont/blob/main/LICENSE.md).
Use, modify and redistribute it for anything except a competing commercial product or service.
Each version becomes Apache-2.0 two years after its release.

---

## Screenshots

<details>
<summary>Wizard and panel</summary>
<br>

<p align="center"><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/01-wizard.png" alt="The setup wizard's main menu" width="640"><br><sub>Setup wizard</sub></p>

<p align="center"><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/02-panel-authors.png" alt="Panel: per-author score trends" width="860"><br><sub>Panel: author trends</sub></p>

<p align="center"><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/04-panel-review-detail.png" alt="Panel: review detail with findings, votes and replies" width="860"><br><sub>Panel: review detail</sub></p>

<p align="center"><img src="https://raw.githubusercontent.com/srcgrp/yolont/main/assets/screenshots/06-panel-scoring-replay.png" alt="Panel: weight sliders replaying recent reviews" width="860"><br><sub>Panel: scoring replay</sub></p>

</details>
