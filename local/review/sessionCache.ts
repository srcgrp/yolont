import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ScoredCategory } from "../../src/scoring/types.js";
import type { ZoneReport } from "../../src/zones/zones.js";
import { SESSIONS_PATH as CACHE_PATH } from "../paths.js";

const MAX_SESSIONS = 3;

import type { RiskAssessment } from "../../src/risk.js";
import type { RejectedFinding } from "../db/repo.js";
import type { RenderInput } from "../../src/comment/render.js";
import type { ChangeType } from "../../src/changeType.js";

export interface CachedReviewSession {
  projectId: number;
  mrIid: number;
  sha: string;
  savedAt: string;
  finalScore: number;
  pass: boolean;
  scoredCategories: ScoredCategory[];
  diffTruncated: boolean;
  omittedFiles?: string[];
  volumeFactor?: number;
  reviewerFocus?: string;
  zoneReport?: ZoneReport;
  risk?: RiskAssessment;
  verification?: RenderInput["verification"];
  /** What verification dropped, for the panel. */
  rejected?: RejectedFinding[];
  /** Settled change type (src/changeType.ts) and why. */
  changeType?: { type: ChangeType; reason: string } | null;
}

function key(projectId: number, mrIid: number, sha: string): string {
  return `${projectId}:${mrIid}:${sha}`;
}

function readAll(): CachedReviewSession[] {
  if (!existsSync(CACHE_PATH)) return [];
  try {
    return JSON.parse(readFileSync(CACHE_PATH, "utf8"));
  } catch {
    return [];
  }
}

function writeAll(sessions: CachedReviewSession[]): void {
  mkdirSync(dirname(CACHE_PATH), { recursive: true });
  writeFileSync(CACHE_PATH, JSON.stringify(sessions, null, 2));
}

/** A prior in-progress review left un-finished (terminated before agree/correct/post) — if
 * still cached, resume from it instead of re-fetching the diff and re-running the LLM. */
export function getCachedSession(projectId: number, mrIid: number, sha: string): CachedReviewSession | undefined {
  return readAll().find((s) => key(s.projectId, s.mrIid, s.sha) === key(projectId, mrIid, sha));
}

/** Called right after scoring, before the agree/correct/post prompts — so a Ctrl-C or
 * cancel anywhere in that flow leaves the expensive part (diff + LLM) resumable. Capped
 * at MAX_SESSIONS, oldest evicted first — this is a short-lived crash recovery aid, not a
 * review history (that's the sqlite `scores` table). */
export function saveSession(session: Omit<CachedReviewSession, "savedAt">): void {
  const sessions = readAll().filter((s) => key(s.projectId, s.mrIid, s.sha) !== key(session.projectId, session.mrIid, session.sha));
  sessions.push({ ...session, savedAt: new Date().toISOString() });
  sessions.sort((a, b) => a.savedAt.localeCompare(b.savedAt));
  while (sessions.length > MAX_SESSIONS) sessions.shift();
  writeAll(sessions);
}

/** Called once a review finishes cleanly (agree/correct + post decision both made) — the
 * cached copy is only for resuming an interrupted run, not a completed one. */
export function clearSession(projectId: number, mrIid: number, sha: string): void {
  writeAll(readAll().filter((s) => key(s.projectId, s.mrIid, s.sha) !== key(projectId, mrIid, sha)));
}
