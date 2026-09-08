import { describe, expect, it } from "vitest";
import { renderComment } from "../src/comment/render.js";
import type { AuthorHistoryRecord } from "../src/history/types.js";
import type { ScoredCategory } from "../src/scoring/types.js";

const record: AuthorHistoryRecord = {
  projectId: 1,
  mrIid: 1,
  sha: "abc123",
  scoredAt: "2026-09-05T00:00:00.000Z",
  finalScore: 90,
  categoryScores: { pr_hygiene: 100 },
  topFindings: [],
};

describe("renderComment category notes", () => {
  it("surfaces a category's note even when it has no findings", () => {
    // Regression: a well-scoring category has nothing in "Top findings" (that section
    // only lists negatives, capped at 5 across all categories), so without rendering
    // `note` a passing category shows up as a bare number with no stated reason why —
    // the LLM's own per-category summary (its pros/cons narrative) was being computed
    // in index.ts and then silently dropped before it ever reached the comment.
    const categories: ScoredCategory[] = [
      {
        name: "pr_hygiene",
        weight: 100,
        effectiveWeight: 100,
        available: true,
        score: 100,
        findings: [],
        note: "Diff is 42 lines, well under the 500-line guideline.",
      },
    ];
    const body = renderComment({
      finalScore: 90,
      pass: true,
      gate: false,
      threshold: 80,
      truncatedDiff: false,
      categories,
      projectWebUrl: "https://gitlab.example.com/group/project",
      sha: "abc123",
      trend: { recentScores: [], weakestCategory: null },
      record,
    });

    expect(body).toContain("### Category notes");
    expect(body).toContain("**pr_hygiene**: Diff is 42 lines, well under the 500-line guideline.");
  });

  it("omits the Category notes section entirely when no category has one", () => {
    const categories: ScoredCategory[] = [
      { name: "pr_hygiene", weight: 100, effectiveWeight: 100, available: true, score: 100, findings: [] },
    ];
    const body = renderComment({
      finalScore: 90,
      pass: true,
      gate: false,
      threshold: 80,
      truncatedDiff: false,
      categories,
      projectWebUrl: "https://gitlab.example.com/group/project",
      sha: "abc123",
      trend: { recentScores: [], weakestCategory: null },
      record,
    });

    expect(body).not.toContain("### Category notes");
  });

  it("escapes stray HTML the LLM puts in a note or finding text", () => {
    // Observed for real against minimax-m3: a category summary came back containing a
    // literal `</summary>\n</item>` fragment, which corrupted the rendered comment's own
    // <details>/<summary> structure. LLM free text is untrusted input the moment it's
    // interpolated into a comment GitLab renders as markdown+HTML.
    const categories: ScoredCategory[] = [
      {
        name: "conventions",
        weight: 100,
        effectiveWeight: 100,
        available: true,
        score: 90,
        note: "Looks fine overall.</summary>\n</item>",
        findings: [
          { severity: "minor", issue: "Uses <script>alert(1)</script> as an example.", suggestion: "<b>bold</b> this instead" },
        ],
      },
    ];
    const body = renderComment({
      finalScore: 90,
      pass: true,
      gate: false,
      threshold: 80,
      truncatedDiff: false,
      categories,
      projectWebUrl: "https://gitlab.example.com/group/project",
      sha: "abc123",
      trend: { recentScores: [], weakestCategory: null },
      record,
    });

    expect(body).not.toContain("</summary>\n</item>");
    expect(body).not.toContain("<script>");
    expect(body).not.toContain("<b>bold</b>");
    expect(body).toContain("&lt;script&gt;");
  });
});
