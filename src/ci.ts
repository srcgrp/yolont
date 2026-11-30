import { readFileSync } from "node:fs";
import type { ForgeType, ProjectRef } from "./forge/types.js";

export interface CiContext {
  forge: { type: ForgeType; host: string; url: string; token: string };
  project: ProjectRef;
  mrIid: number;
  pipelineId: number;
  /** Merge base to diff from, when the platform gives one. */
  baseSha?: string;
  /** The checkout isn't the PR's code (GitHub pull_request_target): take the diff from the API. */
  apiDiffOnly: boolean;
  projectWebUrl: string;
}

export type CiDetection = { ok: true; ctx: CiContext } | { ok: false; reason: string };

/**
 * Reads which MR/PR to review from the CI platform's own variables. The forge token is only
 * ever paired with the host that same platform reports (CI_SERVER_URL / GITHUB_SERVER_URL),
 * never with anything taken from the repo or the PR.
 */
export function detectCi(env: NodeJS.ProcessEnv, readEvent: (path: string) => string = (p) => readFileSync(p, "utf8")): CiDetection {
  if (env.GITHUB_ACTIONS === "true") return detectGitHub(env, readEvent);
  if (env.GITLAB_CI === "true" || env.CI_SERVER_URL) return detectGitLab(env);
  return { ok: false, reason: "No supported CI detected (GitLab CI or GitHub Actions). For local reviews use the `yolont` CLI." };
}

function detectGitLab(env: NodeJS.ProcessEnv): CiDetection {
  const mrIid = Number(env.CI_MERGE_REQUEST_IID);
  if (!mrIid) return { ok: false, reason: "Not a merge request pipeline — nothing to do." };
  const url = need(env, "CI_SERVER_URL");
  return {
    ok: true,
    ctx: {
      forge: { type: "gitlab", host: new URL(url).host.toLowerCase(), url, token: need(env, "GITLAB_API_TOKEN") },
      project: Number(need(env, "CI_PROJECT_ID")),
      mrIid,
      pipelineId: Number(need(env, "CI_PIPELINE_ID")),
      baseSha: env.CI_MERGE_REQUEST_DIFF_BASE_SHA || undefined,
      apiDiffOnly: false,
      projectWebUrl: env.CI_PROJECT_URL ?? url,
    },
  };
}

interface PullEvent {
  pull_request?: {
    number: number;
    base: { sha: string; repo: { full_name: string } };
    head: { repo: { full_name: string } | null };
  };
}

function detectGitHub(env: NodeJS.ProcessEnv, readEvent: (path: string) => string): CiDetection {
  const event = env.GITHUB_EVENT_NAME;
  if (event !== "pull_request" && event !== "pull_request_target") return { ok: false, reason: `Event '${event}' is not a pull request — nothing to do.` };
  const pr = (JSON.parse(readEvent(need(env, "GITHUB_EVENT_PATH"))) as PullEvent).pull_request;
  if (!pr) return { ok: false, reason: "Event payload has no pull_request." };
  const repo = need(env, "GITHUB_REPOSITORY");
  const fork = pr.head.repo?.full_name !== pr.base.repo.full_name;
  if (fork && event === "pull_request") {
    // GitHub gives fork PRs a read-only token and no secrets, so nothing could be posted.
    return { ok: false, reason: "PR comes from a fork: GitHub gives `pull_request` runs no secrets and a read-only token. Use `on: pull_request_target` to review fork PRs (see the README)." };
  }
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  const token = env.GITHUB_TOKEN || env.INPUT_GITHUB_TOKEN || env["INPUT_GITHUB-TOKEN"];
  if (!token) throw new Error("Missing GitHub token: pass `github-token` to the action or set GITHUB_TOKEN.");
  return {
    ok: true,
    ctx: {
      forge: { type: "github", host: new URL(server).host.toLowerCase(), url: server, token },
      project: repo,
      mrIid: pr.number,
      pipelineId: Number(env.GITHUB_RUN_ID) || 0,
      baseSha: pr.base.sha,
      // pull_request_target checks out the base branch, not the PR: a local diff would be empty.
      apiDiffOnly: event === "pull_request_target",
      projectWebUrl: `${server.replace(/\/$/, "")}/${repo}`,
    },
  };
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}
