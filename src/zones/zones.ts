import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import { z } from "zod";
import type { ZoneVerdict } from "../llm/schema.js";

/**
 * Zones (see PERF_ZONES.md): parts of a project rated by how costly a mistake there is —
 * red = runs on every start/request/render or is hard to undo, green = rarely runs. Matching changed files to
 * zones is done here in code; the LLM only gives a verdict on the zones that matched.
 */

export const ZoneLevelSchema = z.enum(["red", "amber", "green"]);

export const ZoneSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "use lowercase-kebab-case"),
  level: ZoneLevelSchema,
  paths: z.array(z.string().min(1)).min(1),
  why: z.string(),
  watch_for: z.array(z.string()).default([]),
  budget: z.string().optional(),
});

export const ZonesFileSchema = z.object({
  zones: z.array(ZoneSchema).superRefine((zones, ctx) => {
    const seen = new Set<string>();
    zones.forEach((zone, i) => {
      if (seen.has(zone.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "id"], message: `duplicate zone id '${zone.id}'` });
      seen.add(zone.id);
    });
  }),
});

export type ZoneLevel = z.infer<typeof ZoneLevelSchema>;
export type Zone = z.infer<typeof ZoneSchema>;

export interface ZoneHit {
  zone: Zone;
  files: string[];
  /** Subset of `files` that matched only because a red zone imports them (zones graph), not by path. */
  viaImport?: string[];
  /** Past reviewer votes on this zone's verdicts in the same project (local memory only). */
  feedback?: string[];
}

/** What a review carries about zones — every zone of the project (for the map) plus what this diff touched. */
export interface ZoneReport {
  zones: Zone[];
  hits: ZoneHit[];
  verdicts: ZoneVerdict[];
}

export class ZonesError extends Error {}

const LEVEL_RANK: Record<ZoneLevel, number> = { red: 0, amber: 1, green: 2 };

/** Missing file = zones are simply off for this project (null), not an error. */
export function loadZones(path: string): Zone[] | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ZonesError(`Could not read zones file at '${path}': ${(err as Error).message}`);
  }
  return parseZones(raw, `Zones file at '${path}'`);
}

/** Validates zones YAML from a string (editor output, generated drafts). Throws ZonesError. */
export function parseZones(raw: string, label = "Zones file"): Zone[] {
  let parsed: unknown;
  try {
    parsed = yaml.load(raw);
  } catch (err) {
    throw new ZonesError(`${label} is not valid YAML: ${(err as Error).message}`);
  }

  const result = ZonesFileSchema.safeParse(parsed);
  if (!result.success) {
    const messages = result.error.issues.map((issue) => `- ${issue.path.join(".")}: ${issue.message}`);
    throw new ZonesError(`${label} is invalid:\n${messages.join("\n")}`);
  }
  return result.data.zones;
}

/** Minimal glob: `**` spans directories, `*` and `?` stay within one path segment. No braces/classes — list several paths instead. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      const slashAfter = glob[i + 2] === "/";
      re += slashAfter ? "(?:.*/)?" : ".*";
      i += slashAfter ? 2 : 1;
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/**
 * Every zone a file falls into is recorded (overlaps allowed); hits are sorted most severe
 * first. With a zones graph, a file a zone transitively imports counts as in that zone too
 * — catches a "green" file that a red one pulls into first load.
 */
export function matchZones(zones: Zone[], files: string[], graph?: ZoneGraph | null): ZoneHit[] {
  const hits: ZoneHit[] = [];
  for (const zone of zones) {
    const patterns = zone.paths.map(globToRegExp);
    const direct = files.filter((f) => patterns.some((re) => re.test(f)));
    const reachable = new Set(graph?.reachable[zone.id] ?? []);
    const viaImport = files.filter((f) => reachable.has(f) && !direct.includes(f));
    if (direct.length + viaImport.length === 0) continue;
    hits.push({ zone, files: [...direct, ...viaImport], ...(viaImport.length > 0 && { viaImport }) });
  }
  return hits.sort((a, b) => LEVEL_RANK[a.zone.level] - LEVEL_RANK[b.zone.level]);
}

/** Offline-generated import reachability (local `cli.ts zones graph`): zone id → repo files its files transitively import. */
export const ZoneGraphSchema = z.object({
  generated_at: z.string(),
  sha: z.string().nullable(),
  reachable: z.record(z.array(z.string())),
});
export type ZoneGraph = z.infer<typeof ZoneGraphSchema>;

/** Missing = path-only matching. Invalid throws ZonesError, which callers already treat as "log, continue without zones". */
export function loadZoneGraph(path: string): ZoneGraph | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ZonesError(`Could not read zones graph at '${path}': ${(err as Error).message}`);
  }
  const result = ZoneGraphSchema.safeParse(JSON.parse(raw));
  if (!result.success) throw new ZonesError(`Zones graph at '${path}' is invalid: ${result.error.message}`);
  return result.data;
}

// Device variants (e.g. Foo.mobile.tsx / Foo.desktop.tsx / Foo.ssr.tsx) are one module
// at build time; TS resolution only ever picks one suffix, so the walk treats siblings as one.
const VARIANT_SUFFIX = /\.(mobile|desktop|ssr)(?=\.[cm]?[jt]sx?$)/;

/**
 * Pure part of graph generation: BFS from each red zone's own files through the import
 * graph (madge `.obj()` shape: file → files it imports), minus the zone's own files.
 * Only red zones — "imported by first-load code" is what the graph is for; doing it for
 * amber would paint every shared util amber and drown the signal.
 */
export function computeReachable(zones: Zone[], repoFiles: string[], imports: Record<string, string[]>): Record<string, string[]> {
  const siblings = new Map<string, string[]>();
  for (const f of repoFiles) {
    const key = f.replace(VARIANT_SUFFIX, "");
    siblings.set(key, [...(siblings.get(key) ?? []), f]);
  }
  const variantsOf = (f: string) => siblings.get(f.replace(VARIANT_SUFFIX, "")) ?? [f];

  const reachable: Record<string, string[]> = {};
  for (const hit of matchZones(zones.filter((z) => z.level === "red"), repoFiles)) {
    const own = new Set(hit.files);
    const seen = new Set<string>(hit.files.flatMap(variantsOf));
    const queue = [...seen];
    while (queue.length > 0) {
      for (const dep of imports[queue.pop()!] ?? []) {
        for (const v of variantsOf(dep)) {
          if (seen.has(v)) continue;
          seen.add(v);
          queue.push(v);
        }
      }
    }
    reachable[hit.zone.id] = [...seen].filter((f) => !own.has(f)).sort();
  }
  return reachable;
}

/** Drops verdicts for zones that weren't in the prompt — the schema enum is a hint, not a guarantee. */
export function keepKnownVerdicts(verdicts: ZoneVerdict[] | undefined, hits: ZoneHit[]): ZoneVerdict[] {
  const ids = new Set(hits.map((h) => h.zone.id));
  return (verdicts ?? []).filter((v) => ids.has(v.zone_id));
}

const LEVEL_STYLE: Record<ZoneLevel, string> = {
  red: "fill:#fde2e2,stroke:#c62828,color:#000",
  amber: "fill:#fff3cd,stroke:#b8860b,color:#000",
  green: "fill:#e3f5e1,stroke:#2e7d32,color:#000",
};

/**
 * Mermaid map of the project's zones, grouped by level. With `hits`, touched zones are
 * bold with their changed-file count and untouched ones are faded — the per-review view.
 * Without, it's the plain project map. GitLab renders ```mermaid blocks natively.
 */
export function renderZonesMermaid(zones: Zone[], hits?: ZoneHit[]): string {
  const touched = new Map(hits?.map((h) => [h.zone.id, h.files.length]));
  const lines = ["```mermaid", "flowchart LR"];
  for (const level of ZoneLevelSchema.options) {
    const inLevel = zones.filter((z) => z.level === level);
    if (inLevel.length === 0) continue;
    lines.push(`  subgraph lvl_${level}["${level.toUpperCase()}"]`);
    for (const zone of inLevel) {
      const count = touched.get(zone.id);
      const label = count ? `${zone.id} · ${count} file(s)` : zone.id;
      lines.push(`    ${nodeId(zone.id)}["${label}"]:::${level}${hits && !count ? "Faded" : ""}`);
    }
    lines.push("  end");
  }
  for (const level of ZoneLevelSchema.options) {
    lines.push(`  classDef ${level} ${LEVEL_STYLE[level]},stroke-width:3px`);
    lines.push(`  classDef ${level}Faded ${LEVEL_STYLE[level]},opacity:0.35`);
  }
  lines.push("```");
  return lines.join("\n");
}

// Mermaid node ids can't contain '-' reliably in every renderer version.
function nodeId(zoneId: string): string {
  return `z_${zoneId.replace(/-/g, "_")}`;
}
