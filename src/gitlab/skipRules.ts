import type { MrMetadata } from "./client.js";

const BOT_AUTHOR_PATTERN = /(^dependabot|\[bot\]$|-bot$)/i;
const SKIP_LABEL = "skip-review";

export interface SkipDecision {
  skip: boolean;
  reason?: string;
}

export function evaluateSkipRules(mr: MrMetadata): SkipDecision {
  if (mr.draft) {
    return { skip: true, reason: "Draft PR — review skipped." };
  }
  if (BOT_AUTHOR_PATTERN.test(mr.authorUsername)) {
    return { skip: true, reason: `Automated author '${mr.authorUsername}' — review skipped.` };
  }
  if (mr.labels.includes(SKIP_LABEL)) {
    return { skip: true, reason: `Labeled '${SKIP_LABEL}' — review skipped.` };
  }
  return { skip: false };
}
