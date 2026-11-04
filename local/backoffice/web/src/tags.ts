export const FINDING_TAGS = [
  "technical-debt",
  "security",
  "performance",
  "bug-risk",
  "breaking-change",
  "missing-tests",
  "style",
  "documentation",
  "duplication",
  "accessibility",
  "danger-zone",
] as const;

export type FindingTag = (typeof FINDING_TAGS)[number];
