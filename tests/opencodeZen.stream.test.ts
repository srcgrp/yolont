import { afterEach, expect, it, vi } from "vitest";
import { OpenCodeZenProvider } from "../src/llm/opencodeZenProvider.js";

afterEach(() => vi.unstubAllGlobals());

it("assembles tool-call arguments from SSE deltas split across chunks", async () => {
  const args = JSON.stringify({ categories: [{ category: "correctness", findings: [], summary: "ok" }] });
  const sse = [
    `data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":${JSON.stringify(args.slice(0, 10))}}}]}}]}\n\n`,
    `data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":${JSON.stringify(args.slice(10))}}}]}}]}\n\ndata: [DONE]\n\n`,
  ].join("");
  // split mid-line to exercise the line buffer
  const chunks = [sse.slice(0, 37), sse.slice(37)];
  const body = new ReadableStream({
    start(c) {
      for (const s of chunks) c.enqueue(new TextEncoder().encode(s));
      c.close();
    },
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 200 })));

  const res = await new OpenCodeZenProvider({ apiKey: "k", model: "m" }).review({
    diff: "",
    truncated: false,
    conventions: "",
    authorHistorySummary: "",
    categories: [{ name: "correctness", description: "bugs" }],
  });
  expect(res.categories[0]?.category).toBe("correctness");
});

it("treats an empty model variable (CI's unset `${{ vars.X }}`) as unset, not as model \"\"", async () => {
  const { createLlmProvider } = await import("../src/llm/index.js");
  const fetchMock = vi.fn().mockRejectedValue(new Error("stop"));
  vi.stubGlobal("fetch", fetchMock);
  await createLlmProvider({ OPENCODE_ZEN_API_KEY: "k", OPENCODE_ZEN_MODEL: "", OPENCODE_ZEN_BASE_URL: "" })
    .complete("hi")
    .catch(() => {});
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toMatch(/^https:\/\//);
  expect(JSON.parse(init.body).model).not.toBe("");
});
