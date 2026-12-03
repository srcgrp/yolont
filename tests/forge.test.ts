import { describe, expect, it } from "vitest";
import { GitHubForge, normalizeConclusion } from "../src/forge/github.js";
import { GitLabForge } from "../src/forge/gitlab.js";
import { parseChangeUrl, PR_SCORE_MARKER } from "../src/forge/index.js";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** Routes "METHOD url-substring" → response; records every call. First match wins. */
function stubFetch(routes: [string, (call: Call) => { status?: number; json?: unknown; text?: string; link?: string }][]) {
  const calls: Call[] = [];
  const fn = (async (input: string, init: RequestInit) => {
    const call: Call = { method: init.method ?? "GET", url: input, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    const route = routes.find(([k]) => {
      const [m, frag] = k.split(" ");
      return m === call.method && call.url.includes(frag!);
    });
    if (!route) throw new Error(`unrouted ${call.method} ${call.url}`);
    const r = route[1](call);
    return new Response(r.text ?? JSON.stringify(r.json ?? null), { status: r.status ?? 200, headers: r.link ? { link: r.link } : {} });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("parseChangeUrl", () => {
  it("parses GitHub PR URLs, ignoring tabs, query and fragment", () => {
    expect(parseChangeUrl("https://github.com/Acme/Widget/pull/42/files?w=1#diff")).toEqual({ type: "github", host: "github.com", projectPath: "Acme/Widget", number: 42 });
    expect(parseChangeUrl("https://ghe.corp.io/a/b/pull/7")?.host).toBe("ghe.corp.io");
  });

  it("parses GitLab MR URLs with subgroups and a port", () => {
    expect(parseChangeUrl("https://git.example.com:8443/g/sub/proj/-/merge_requests/12/diffs")).toEqual({ type: "gitlab", host: "git.example.com:8443", projectPath: "g/sub/proj", number: 12 });
  });

  it("strips a configured GitLab sub-path", () => {
    expect(parseChangeUrl("https://host/gitlab/g/p/-/merge_requests/3", ["https://host/gitlab"])?.projectPath).toBe("g/p");
    expect(parseChangeUrl("https://host/gitlab/g/p/-/merge_requests/3")?.projectPath).toBe("gitlab/g/p");
  });

  it("rejects non-change URLs", () => {
    expect(parseChangeUrl("https://github.com/a/b")).toBeNull();
    expect(parseChangeUrl("not a url")).toBeNull();
  });
});

describe("GitHubForge", () => {
  it("follows Link pagination when finding the summary comment, and edits it", async () => {
    const { fn, calls } = stubFetch([
      ["GET page=2", () => ({ json: [{ id: 99, body: `old ${PR_SCORE_MARKER}`, user: { login: "github-actions[bot]", type: "Bot" }, author_association: "NONE", created_at: "" }] })],
      // A stranger pasting the marker on a public repo must not be taken for our comment.
      ["GET /issues/5/comments", () => ({ json: [{ id: 1, body: `fake ${PR_SCORE_MARKER}`, user: { login: "x", type: "User" }, author_association: "NONE", created_at: "" }], link: '<https://api.github.com/repos/o/r/issues/5/comments?per_page=100&page=2>; rel="next"' })],
      ["PATCH /issues/comments/99", () => ({ json: {} })],
    ]);
    await new GitHubForge({ token: "t", fetch: fn }).upsertPrScoreNote("o/r", 5, "new");
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://api.github.com/repos/o/r/issues/5/comments?per_page=100",
      "GET https://api.github.com/repos/o/r/issues/5/comments?per_page=100&page=2",
      "PATCH https://api.github.com/repos/o/r/issues/comments/99",
    ]);
    expect(calls[0]!.headers.Authorization).toBe("Bearer t");
  });

  it("opens a memory PR once, then only updates its description", async () => {
    let open: { number: number; html_url: string }[] = [];
    const { fn, calls } = stubFetch([
      ["GET /pulls", () => ({ json: open })],
      ["POST /pulls", () => ((open = [{ number: 4, html_url: "https://github.com/t/mem/pull/4" }]), { json: open[0] })],
      ["PATCH /pulls/4", () => ({ json: {} })],
    ]);
    const gh = new GitHubForge({ token: "t", fetch: fn });
    const opts = { sourceBranch: "yolont/saeed-1a2b", targetBranch: "main", title: "Yolont memory: Saeed", description: "v1" };
    expect(await gh.openOrUpdateChangeRequest("t/mem", opts)).toEqual({ url: "https://github.com/t/mem/pull/4", created: true });
    expect(await gh.openOrUpdateChangeRequest("t/mem", { ...opts, description: "v2" })).toEqual({ url: "https://github.com/t/mem/pull/4", created: false });
    expect(decodeURIComponent(calls[0]!.url)).toContain("head=t:yolont/saeed-1a2b&base=main");
    expect(calls[1]!.body).toEqual({ title: "Yolont memory: Saeed", head: "yolont/saeed-1a2b", base: "main", body: "v1" });
    expect(calls.at(-1)).toMatchObject({ method: "PATCH", body: { body: "v2" } });
  });

  it("scopes the author search to one repo when asked", async () => {
    const { fn, calls } = stubFetch([["GET /search/issues", () => ({ json: { items: [] } })]]);
    await new GitHubForge({ token: "t", fetch: fn }).listAuthorMergeRequests("dev", 20, "o/r");
    expect(decodeURIComponent(calls[0]!.url)).toContain("author:dev is:merged repo:o/r");
  });

  it("fetches the diff with the diff media type, on GHE's API base", async () => {
    const { fn, calls } = stubFetch([["GET /pulls/3", () => ({ text: "diff --git a/x b/x" })]]);
    expect(await new GitHubForge({ host: "ghe.corp.io", token: "t", fetch: fn }).getMrDiffText("o/r", 3)).toBe("diff --git a/x b/x");
    expect(calls[0]!.url).toBe("https://ghe.corp.io/api/v3/repos/o/r/pulls/3");
    expect(calls[0]!.headers.Accept).toBe("application/vnd.github.diff");
  });

  it("resolves a numeric repo id once, then posts a RIGHT-side review comment", async () => {
    const { fn, calls } = stubFetch([
      ["GET /repositories/123", () => ({ json: { id: 123, full_name: "o/r", name: "r", html_url: "" } })],
      ["POST /pulls/8/comments", () => ({ json: { id: 555, node_id: "N", body: "", user: null, created_at: "" } })],
    ]);
    const gh = new GitHubForge({ token: "t", fetch: fn });
    const pos = { baseSha: "b", startSha: "b", headSha: "h", filePath: "src/a.ts", line: 10, oldLine: 9 };
    expect(await gh.postFindingDiscussion(123, 8, "body", pos)).toEqual({ discussionId: "555", noteId: 555 });
    await gh.postFindingDiscussion(123, 8, "body", pos);
    expect(calls.filter((c) => c.url.includes("/repositories/")).length).toBe(1);
    expect(calls[1]!.body).toEqual({ body: "body", commit_id: "h", path: "src/a.ts", line: 10, side: "RIGHT" });
  });

  it("replies on the thread root, and falls back to a new reply when the old one is gone", async () => {
    const { fn, calls } = stubFetch([
      ["PATCH /pulls/comments/77", () => ({ status: 404, text: "gone" })],
      ["POST /pulls/8/comments/555/replies", () => ({ json: { id: 78 } })],
    ]);
    expect(await new GitHubForge({ token: "t", fetch: fn }).upsertDiscussionReply("o/r", 8, "555", "ok", 77)).toBe(78);
    expect(calls[1]!.body).toEqual({ body: "ok" });
  });

  it("resolves a thread via GraphQL by matching the root comment's node id", async () => {
    const { fn, calls } = stubFetch([
      ["GET /pulls/comments/555", () => ({ json: { id: 555, node_id: "ROOT" } })],
      [
        "POST /graphql",
        (c) =>
          (c.body as { query: string }).query.startsWith("query")
            ? { json: { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "T1", comments: { nodes: [{ id: "OTHER" }] } }, { id: "T2", comments: { nodes: [{ id: "ROOT" }] } }] } } } } } }
            : { json: { data: {} } },
      ],
    ]);
    await new GitHubForge({ token: "t", fetch: fn }).resolveDiscussion("o/r", 8, "555", true);
    const mutation = calls.at(-1)!.body as { query: string; variables: { id: string } };
    expect(mutation.query).toContain("resolveReviewThread");
    expect(mutation.variables.id).toBe("T2");
  });

  it("groups review comments into threads by root", async () => {
    const { fn } = stubFetch([
      [
        "GET /pulls/8/comments",
        () => ({
          json: [
            { id: 1, body: "root", user: { login: "bot" }, created_at: "", path: "a", line: 3 },
            { id: 2, body: "reply", user: { login: "dev" }, created_at: "", path: "a", line: 3, in_reply_to_id: 1 },
          ],
        }),
      ],
    ]);
    const threads = await new GitHubForge({ token: "t", fetch: fn }).listMrDiscussionThreads("o/r", 8);
    expect(threads).toHaveLength(1);
    expect(threads[0]!.discussionId).toBe("1");
    expect(threads[0]!.notes.map((n) => n.authorUsername)).toEqual(["bot", "dev"]);
  });

  it("lists blobs from the recursive tree and reads raw files, encoding each path segment", async () => {
    const { fn, calls } = stubFetch([
      ["GET /git/trees/main", () => ({ json: { truncated: false, tree: [{ path: "src", type: "tree" }, { path: "src/a b.ts", type: "blob" }] } })],
      ["GET /contents/src/a%20b.ts", () => ({ text: "code" })],
      ["GET /contents/missing", () => ({ status: 404, text: "{}" })],
    ]);
    const gh = new GitHubForge({ token: "t", fetch: fn });
    expect(await gh.listFiles("o/r", "main")).toEqual(["src/a b.ts"]);
    expect(await gh.readFile("o/r", "src/a b.ts", "main")).toBe("code");
    expect(calls[1]!.url).toBe("https://api.github.com/repos/o/r/contents/src/a%20b.ts?ref=main");
    expect(calls[1]!.headers.Accept).toBe("application/vnd.github.raw");
    expect(await gh.readFile("o/r", "missing", "main")).toBeNull();
  });

  it("maps check conclusions onto scoreFromJob's vocabulary", () => {
    expect(normalizeConclusion("completed", "success")).toBe("success");
    expect(normalizeConclusion("completed", "timed_out")).toBe("failed");
    expect(normalizeConclusion("in_progress", null)).toBe("in_progress");
  });
});

import { parseGitAddress, probeForgeType } from "../src/forge/index.js";

describe("parseGitAddress", () => {
  it("handles remotes in every shape git prints", () => {
    expect(parseGitAddress("git@gitlab.com:group/sub/proj.git")).toEqual({ host: "gitlab.com", projectPath: "group/sub/proj" });
    expect(parseGitAddress("ssh://git@git.corp.io:2222/g/p.git")).toEqual({ host: "git.corp.io", projectPath: "g/p" });
    expect(parseGitAddress("https://github.com/Owner/Repo.git")).toEqual({ host: "github.com", projectPath: "Owner/Repo" });
    expect(parseGitAddress("https://git.corp.io:8443/g/p/-/tree/main")).toEqual({ host: "git.corp.io:8443", projectPath: "g/p" });
    expect(parseGitAddress("https://host/gitlab/g/p", ["https://host/gitlab"])?.projectPath).toBe("g/p");
  });

  it("keeps the change ref for MR/PR URLs", () => {
    expect(parseGitAddress("https://github.com/o/r/pull/9")?.ref?.number).toBe(9);
  });

  it("rejects junk", () => {
    expect(parseGitAddress("hello")).toBeNull();
    expect(parseGitAddress("https://github.com/onlyowner")).toBeNull();
  });
});

describe("probeForgeType", () => {
  const json = (status: number) => new Response("{}", { status, headers: { "content-type": "application/json" } });
  it("detects GitLab by /api/v4/version, even when it says 401", async () => {
    const f = (async (u: string) => (u.endsWith("/api/v4/version") ? json(401) : json(404))) as unknown as typeof fetch;
    expect(await probeForgeType("git.corp.io", f)).toBe("gitlab");
  });
  it("detects GitHub Enterprise by /api/v3/meta", async () => {
    const f = (async (u: string) => (u.endsWith("/api/v3/meta") ? json(200) : new Response("<html>", { status: 404 }))) as unknown as typeof fetch;
    expect(await probeForgeType("ghe.corp.io", f)).toBe("github");
  });
  it("returns null when unreachable", async () => {
    const f = (async () => Promise.reject(new Error("ENOTFOUND"))) as unknown as typeof fetch;
    expect(await probeForgeType("nowhere.test", f)).toBeNull();
  });
});

describe("re-review forge calls", () => {
  it("GitHub removes a label by name, and only logs when that fails", async () => {
    const { fn, calls } = stubFetch([["DELETE /labels/", () => ({ status: 404, json: { message: "Label does not exist" } })]]);
    await new GitHubForge({ token: "t", fetch: fn }).removeLabel("o/r", 5, "yolont rereview");
    expect(calls[0]!.url).toContain("/repos/o/r/issues/5/labels/yolont%20rereview");
  });

  const gitlab = (me: () => Promise<{ id: number; username: string }>, notes: { id: number; body: string; author: { id: number } }[]) => {
    const forge = new GitLabForge({ url: "https://gitlab.example.com", token: "t" });
    const edits: number[] = [];
    (forge as unknown as { api: unknown }).api = {
      Users: { showCurrentUser: me },
      MergeRequestNotes: { all: async () => notes, edit: async (_p: unknown, _m: unknown, id: number) => void edits.push(id), create: async () => void edits.push(-1) },
    };
    return { forge, edits };
  };
  const notes = [
    { id: 1, body: `${PR_SCORE_MARKER} forged by the author`, author: { id: 99 } },
    { id: 2, body: `${PR_SCORE_MARKER} ours`, author: { id: 7 } },
  ];

  it("GitLab reads and edits only the bot's own score note, not a pasted marker", async () => {
    const { forge, edits } = gitlab(async () => ({ id: 7, username: "bot" }), notes);
    expect(await forge.getOwnPrScoreNote(1, 5)).toContain("ours");
    await forge.upsertPrScoreNote(1, 5, "new");
    expect(edits).toEqual([2]);
  });

  it("GitLab without its own user: no re-review state, upsert falls back to the first marker note", async () => {
    const { forge, edits } = gitlab(() => Promise.reject(new Error("403")), notes);
    expect(await forge.getOwnPrScoreNote(1, 5)).toBeNull();
    await forge.upsertPrScoreNote(1, 5, "new");
    expect(edits).toEqual([1]);
  });
});
