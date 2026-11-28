import { describe, expect, it } from "vitest";
import { detectCi } from "../src/ci.js";

const event = (headRepo: string | null) =>
  JSON.stringify({ pull_request: { number: 7, base: { sha: "b1", repo: { full_name: "o/r" } }, head: { repo: headRepo ? { full_name: headRepo } : null } } });

const gh = (extra: Record<string, string> = {}) => ({
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_EVENT_PATH: "/ev.json",
  GITHUB_REPOSITORY: "o/r",
  GITHUB_RUN_ID: "42",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_TOKEN: "ghs_x",
  ...extra,
});

describe("detectCi", () => {
  it("reads a GitLab MR pipeline and binds the token to CI_SERVER_URL's host", () => {
    const d = detectCi({ GITLAB_CI: "true", CI_SERVER_URL: "https://Git.Corp.io:8443", CI_MERGE_REQUEST_IID: "3", CI_PROJECT_ID: "9", CI_PIPELINE_ID: "5", GITLAB_API_TOKEN: "glpat-x", CI_MERGE_REQUEST_DIFF_BASE_SHA: "abc" });
    expect(d).toMatchObject({ ok: true, ctx: { forge: { type: "gitlab", host: "git.corp.io:8443", token: "glpat-x" }, project: 9, mrIid: 3, pipelineId: 5, baseSha: "abc", apiDiffOnly: false } });
  });

  it("skips a GitLab pipeline that isn't for an MR", () => {
    expect(detectCi({ GITLAB_CI: "true", CI_SERVER_URL: "https://gitlab.com" }).ok).toBe(false);
  });

  it("reads a GitHub pull_request event", () => {
    const d = detectCi(gh(), () => event("o/r"));
    expect(d).toMatchObject({ ok: true, ctx: { forge: { type: "github", host: "github.com", token: "ghs_x" }, project: "o/r", mrIid: 7, pipelineId: 42, baseSha: "b1", apiDiffOnly: false, projectWebUrl: "https://github.com/o/r" } });
  });

  it("takes the action input token when GITHUB_TOKEN isn't exported", () => {
    const d = detectCi(gh({ GITHUB_TOKEN: "", INPUT_GITHUB_TOKEN: "ghs_in" }), () => event("o/r"));
    expect(d.ok && d.ctx.forge.token).toBe("ghs_in");
  });

  it("refuses a fork PR on pull_request, but takes it on pull_request_target with the API diff", () => {
    expect(detectCi(gh(), () => event("stranger/r")).ok).toBe(false);
    expect(detectCi(gh(), () => event(null)).ok).toBe(false); // deleted fork
    const d = detectCi(gh({ GITHUB_EVENT_NAME: "pull_request_target" }), () => event("stranger/r"));
    expect(d.ok && d.ctx.apiDiffOnly).toBe(true);
  });

  it("ignores non-PR GitHub events and unknown CIs", () => {
    expect(detectCi(gh({ GITHUB_EVENT_NAME: "push" }), () => "{}").ok).toBe(false);
    expect(detectCi({}).ok).toBe(false);
  });
});
