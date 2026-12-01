import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { globToRegExp, parseZones, type Zone } from "../../src/zones/zones.js";
import { resolveProjectFiles } from "../conventions/resolve.js";
import type { LLMProvider } from "../../src/llm/provider.js";
import { INSTALL_ROOT, ZONE_TEMPLATES_DIR } from "../paths.js";
import { writeSetupState } from "../setup/state.js";
import { projectSettingsDir } from "../sync/source.js";

/**
 * Phase 4: a first zones.yaml from stack templates matched against the real file tree. Paths
 * only, deterministic, nothing leaves the machine. Zones are optional — skipping is a saved answer.
 */

/** Stack-specific first (nextjs beats react-spa), generic always last. */
export function templatesFor(stack: string[]): string[] {
  const ids: string[] = [];
  if (stack.includes("nextjs")) ids.push("nextjs");
  else if (stack.includes("react")) ids.push("react-spa");
  if (stack.includes("node-api")) ids.push("node-api");
  return [...ids, "generic"];
}

export const loadTemplate = (id: string): Zone[] => parseZones(readFileSync(join(ZONE_TEMPLATES_DIR, `${id}.yaml`), "utf8"), `Zone template '${id}'`);

export interface ZonesDraft {
  zones: Zone[];
  /** zone id → how many repo files it matches today */
  matched: Record<string, number>;
  templates: string[];
}

/**
 * Keeps only globs that match a real file (so the draft reads like this repo) and drops zones
 * left with none. A zone id seen earlier wins (templates share ids like `migrations`). Generic
 * zones whose files a stack zone already covers are dropped as noise.
 */
export function draftZones(files: string[], stack: string[]): ZonesDraft {
  const templates = templatesFor(stack);
  const zones: Zone[] = [];
  const matched: Record<string, number> = {};
  const covered = new Set<string>();
  for (const t of templates) {
    for (const zone of loadTemplate(t)) {
      if (zones.some((z) => z.id === zone.id)) continue;
      const paths = zone.paths.filter((p) => files.some((f) => globToRegExp(p).test(f)));
      if (!paths.length) continue;
      const res = paths.map(globToRegExp);
      const hits = files.filter((f) => res.some((r) => r.test(f)));
      if (t === "generic" && templates.length > 1 && hits.every((f) => covered.has(f))) continue;
      if (t !== "generic") hits.forEach((f) => covered.add(f));
      zones.push({ ...zone, paths });
      matched[zone.id] = hits.length;
    }
  }
  return { zones, matched, templates };
}

// ---- LLM draft: folder tree (+ conventions) in, zones.yaml out. No file contents are sent. ----

export const ZONES_EXAMPLE_PATH = join(INSTALL_ROOT, "templates", "zones-example.yaml");
const CONVENTIONS_CAP = 12_000;

export function zonesPrompt(project: string, stack: string[], tree: string, conventions?: string): string {
  const conv = conventions?.trim().slice(0, CONVENTIONS_CAP);
  return `You map the performance and risk zones of a project for the code-review bot Yolont. A reviewer LLM reads them: a PR that touches a red zone gets extra scrutiny for what that zone's "watch_for" lists.

Project: ${project}
Detected stack: ${stack.join(", ") || "unknown"}

Rules:
- level: red = runs on every start/request/render or is hard to undo (entry, bootstrap, providers, shell, middleware, global config, trackers, migrations, auth); amber = shared by many places (store, shared hooks/utils, UI primitives, API client, routing tables); green = lazy or rarely runs (lazy pages, tests, docs, tooling).
- Cover the topics the example covers when this project has them: bootstrap, providers, shell, tracking/config, routing, store, shared helpers, primitives, lazy pages, tests/docs. Add project-specific ones the tree or conventions show. 5–12 zones.
- paths: quoted globs that match folders in the tree below (** spans folders, * stays in one segment, no {a,b}). Don't invent folders.
- why: one line, the cost of a mistake there. watch_for: 2–4 concrete, diff-checkable items for this stack. budget: only where a number makes sense.
- Ids: lowercase-kebab, unique.

Format example (another project: copy the shape and depth, not its paths):
<example>
${readFileSync(ZONES_EXAMPLE_PATH, "utf8").trim()}
</example>

Answer with exactly one block and nothing else:
<zones>
zones:
  - id: …
</zones>

Folder tree:
${tree}
${conv ? `\nThe team's conventions (hints at the architecture):\n<conventions>\n${conv}\n</conventions>\n` : ""}`;
}

/** The YAML inside <zones>…</zones> (code fences tolerated). */
export function parseGeneratedZones(text: string): string {
  const raw = text.match(/<zones>([\s\S]*?)(?:<\/zones>|$)/)?.[1] ?? text;
  return raw.trim().replace(/^```(?:ya?ml)?\n/, "").replace(/\n```$/, "") + "\n";
}

/** Like draftZones' pruning: globs that match no real file go, zones left without globs go. */
export function keepMatching(zones: Zone[], files: string[]): { zones: Zone[]; matched: Record<string, number>; dropped: string[] } {
  const kept: Zone[] = [];
  const matched: Record<string, number> = {};
  const dropped: string[] = [];
  for (const z of zones) {
    const paths = z.paths.filter((p) => files.some((f) => globToRegExp(p).test(f)));
    dropped.push(...z.paths.filter((p) => !paths.includes(p)).map((p) => `${z.id}: ${p}`));
    if (!paths.length) continue;
    const res = paths.map(globToRegExp);
    kept.push({ ...z, paths });
    matched[z.id] = files.filter((f) => res.some((r) => r.test(f))).length;
  }
  return { zones: kept, matched, dropped };
}

export async function generateZones(provider: LLMProvider, prompt: string): Promise<string> {
  return parseGeneratedZones(await provider.complete(prompt));
}

const HEADER = `# Yolont zones: parts of this project where a mistake costs more, so reviews call them out.
# level: red = runs on every start/request/render or is hard to undo; amber = widely shared; green = rarely runs.
# paths: globs (** spans folders, * stays in one). Zones are optional; a project with none reviews fine.
# Commit as .yolont/zones.yaml to share with the team and CI.
`;

export function renderZonesYaml(zones: Zone[], templates: string[] = []): string {
  const plain = zones.map(({ budget, watch_for, ...z }) => ({ ...z, ...(watch_for.length && { watch_for }), ...(budget && { budget }) }));
  return `${HEADER}${templates.length ? `# Drafted from templates: ${templates.join(", ")}\n` : ""}${yaml.dump({ zones: plain }, { lineWidth: 140, flowLevel: 3 })}`;
}

/** Validates (ZonesError on bad YAML/schema) and writes the user-dir zones.yaml. An empty list is saved as "skip", not a file. */
export function saveZones(host: string, path: string, raw: string): string | null {
  if (!parseZones(raw).length) {
    skipZones(host, path);
    return null;
  }
  const dir = projectSettingsDir(host, path);
  mkdirSync(dir, { recursive: true });
  const out = join(dir, "zones.yaml");
  writeFileSync(out, raw.endsWith("\n") ? raw : `${raw}\n`);
  return out;
}

export const skipZones = (host: string, path: string) => writeSetupState(host, path, { zones: "skip" });

export function currentZones(host: string, path: string): { path: string | null; fromRepo: boolean; graph: string | null } {
  const f = resolveProjectFiles(host, path);
  return { path: f.zones, fromRepo: !!f.zones && !f.zones.startsWith(projectSettingsDir(host, path)), graph: f.zonesGraph };
}
