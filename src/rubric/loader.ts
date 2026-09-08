import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import { RubricSchema, type Rubric } from "./schema.js";

export class RubricError extends Error {}

export function loadRubric(path: string): Rubric {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new RubricError(`Could not read rubric file at '${path}': ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(raw);
  } catch (err) {
    throw new RubricError(`Rubric file at '${path}' is not valid YAML: ${(err as Error).message}`);
  }

  const result = RubricSchema.safeParse(parsed);
  if (!result.success) {
    const messages = result.error.issues.map((issue) => `- ${issue.path.join(".")}: ${issue.message}`);
    throw new RubricError(`Rubric file at '${path}' is invalid:\n${messages.join("\n")}`);
  }

  return result.data;
}
