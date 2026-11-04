export interface DiffStats {
  added: number;
  deleted: number;
  files: number;
}

export function computeDiffStats(diffText: string): DiffStats {
  let added = 0;
  let deleted = 0;
  let files = 0;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) files++;
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) deleted++;
  }
  return { added, deleted, files };
}

/** 100 at or under maxLines, linearly down to 0 by 2x maxLines. */
export function scoreDiffSize(stats: DiffStats, maxLines: number): { score: number; note?: string } {
  const total = stats.added + stats.deleted;
  if (total <= maxLines) {
    return { score: 100 };
  }
  const over = total - maxLines;
  const score = Math.max(0, Math.round(100 - (over / maxLines) * 100));
  return { score, note: `Diff is ${total} lines (+${stats.added}/-${stats.deleted}), over the ${maxLines}-line guideline.` };
}
