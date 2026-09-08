import { describe, expect, it } from "vitest";
import { renderComment } from "../src/comment/render.js";
import { extractEmbeddedRecord } from "../src/history/rebuild.js";
import type { AuthorHistoryRecord } from "../src/history/types.js";
import type { ScoredCategory } from "../src/scoring/types.js";

const record: AuthorHistoryRecord = {
  projectId: 1,
  mrIid: 42,
  sha: "abc123",
  scoredAt: "2026-09-05T00:00:00.000Z",
  finalScore: 77,
  categoryScores: { conventions: 70 },
  topFindings: ["some finding"],
};

describe("history round-trip through a rendered comment", () => {
  it("extracts the exact record back out of a normal comment", () => {
    const categories: ScoredCategory[] = [
      { name: "conventions", weight: 100, effectiveWeight: 100, available: true, score: 70, findings: [] },
    ];
    const body = renderComment({
      finalScore: 77,
      pass: false,
      gate: false,
      threshold: 80,
      truncatedDiff: false,
      categories,
      projectWebUrl: "https://gitlab.example.com/group/project",
      sha: "abc123",
      trend: { recentScores: [], weakestCategory: null },
      record,
    });

    expect(extractEmbeddedRecord(body)).toEqual(record);
  });

  it("survives a finding whose issue text contains a stray ```json fence", () => {
    // This is exactly the collision the marker-based delimiter (JSON_DATA_START/END)
    // exists to prevent: a bare ```json/``` regex would grab this fence instead of
    // the real data block, since it appears earlier in the rendered comment.
    const categories: ScoredCategory[] = [
      {
        name: "conventions",
        weight: 100,
        effectiveWeight: 100,
        available: true,
        score: 70,
        findings: [
          {
            severity: "major",
            issue: 'Config uses a raw literal instead of a constant, e.g. ```json\n{"foo": 1}\n```',
          },
        ],
      },
    ];
    const body = renderComment({
      finalScore: 77,
      pass: false,
      gate: false,
      threshold: 80,
      truncatedDiff: false,
      categories,
      projectWebUrl: "https://gitlab.example.com/group/project",
      sha: "abc123",
      trend: { recentScores: [], weakestCategory: null },
      record,
    });

    expect(extractEmbeddedRecord(body)).toEqual(record);
  });

  it("returns null for a note with no embedded record", () => {
    expect(extractEmbeddedRecord("just a regular comment, no marker here")).toBeNull();
  });
});
