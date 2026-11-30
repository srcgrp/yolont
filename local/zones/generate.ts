import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { globToRegExp, parseZones, type Zone } from "../../src/zones/zones.js";
import { resolveProjectFiles } from "../conventions/resolve.js";
import { ZONE_TEMPLATES_DIR } from "../paths.js";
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
