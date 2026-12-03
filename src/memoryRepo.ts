import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";

/**
 * A team memory repo (see local/sync) checked out next to the code, read-only, in CI.
 *
 *   projects/<host>/<path>/{conventions.md, zones.yaml, zones.graph.json, rubric.yml}
 *   projects/<host>/<path>/records/<member>/<uid>.json
 *
 * The CI job clones it (actions/checkout or git clone with the job token) and passes the folder
 * as YOLONT_MEMORY_DIR, so Yolont itself never handles a token for it. Only what's merged to the
 * repo's main branch is checked out, and that is all a review ever sees.
 *
 * Records are read with a narrow schema here (the full one is local/sync/records.ts, which CI
 * doesn't bundle); local/sync/ciMemory.test.ts checks the two still agree.
 */

/** Same layout as local/sync/records.ts sourceProjectDir: lowercased key, ':' (a port) → '_'. */
export function memoryProjectDir(memoryDir: string, host: string, path: string): string {
  const segments = path.toLowerCase().split("/").filter(Boolean);
  if (segments.some((s) => s === "." || s === "..")) throw new Error(`Bad project path '${path}'`);
  return join(memoryDir, "projects", host.toLowerCase().replace(/:/g, "_"), ...segments);
}

/** A shared file for this project from the memory repo, or null. */
export function memoryFile(projectDir: string | null, name: string): string | null {
  const p = projectDir ? join(projectDir, name) : null;
  return p && existsSync(p) ? p : null;
}

const Correction = z.object({
  kind: z.literal("correction"),
  mr: z.object({ author: z.string(), iid: z.number() }),
  category: z.string().nullable(),
  originalScore: z.number(),
  correctedScore: z.number(),
  reason: z.string(),
  correctedNote: z.string().nullable(),
  createdAt: z.string(),
});
const Insight = z.object({
  kind: z.literal("insight"),
  host: z.string(),
  project: z.object({ path: z.string() }).nullable(),
  author: z.string().nullable(),
  text: z.string(),
  createdAt: z.string(),
});
const MemoryRecord = z.discriminatedUnion("kind", [Correction, Insight]);

const KIND_RE = /"kind"\s*:\s*"(correction|insight)"/;

/**
 * The memory-repo half of the prompt's author context, in the same words local reviews use
 * (local/memory/context.ts): this author's and the team's insights, and human score corrections
 * on this author's PRs. A host-wide insight (project null) is filed under one of its projects,
 * so the whole host folder is searched for those.
 */
export function memoryNotesForPrompt(memoryDir: string, host: string, path: string, author: string): string {
  const hostDir = join(memoryDir, "projects", host.toLowerCase().replace(/:/g, "_"));
  const projectDir = memoryProjectDir(memoryDir, host, path) + sep;
  if (!existsSync(hostDir)) return "";
  const who = author.toLowerCase();
  const corrections: z.infer<typeof Correction>[] = [];
  const insights: z.infer<typeof Insight>[] = [];

  let entries: string[];
  try {
    entries = readdirSync(hostDir, { recursive: true }) as string[];
  } catch {
    return ""; // never fail a review over team memory
  }
  for (const rel of entries) {
    if (!rel.endsWith(".json") || !rel.split(sep).includes("records")) continue;
    const file = join(hostDir, rel);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (!KIND_RE.test(text)) continue; // reviews, votes, tags: the bulk of the repo, never parsed
    let parsed;
    try {
      parsed = MemoryRecord.safeParse(JSON.parse(text));
    } catch {
      continue;
    }
    if (!parsed.success) continue;
    const r = parsed.data;
    const here = file.startsWith(projectDir);
    if (r.kind === "correction") {
      if (here && r.mr.author.toLowerCase() === who) corrections.push(r);
    } else if ((here || r.project === null) && r.host.toLowerCase() === host.toLowerCase() && (r.author === null || r.author.toLowerCase() === who)) {
      insights.push(r);
    }
  }

  const newest = <T extends { createdAt: string }>(xs: T[]) => xs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5);
  const lines: string[] = [];
  if (insights.length > 0) {
    lines.push("Learned insights (team memory):");
    for (const i of newest(insights)) lines.push(`- ${i.text}`);
  }
  if (corrections.length > 0) {
    lines.push("Recent human corrections (a reviewer disagreed with a prior automated score — weight these heavily):");
    for (const c of newest(corrections)) {
      lines.push(`- [${c.category ?? "overall"}] was scored ${c.originalScore}, human corrected to ${c.correctedScore}${c.reason.trim() ? `: ${c.reason}` : ""}`);
      if (c.correctedNote) lines.push(`  corrected description: ${c.correctedNote}`);
    }
  }
  return lines.join("\n");
}
