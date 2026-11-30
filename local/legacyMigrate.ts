import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { slugifyProjectPath } from "./conventions/resolve.js";
import { DATA_DIR, DB_PATH, INSTALL_ROOT, SESSIONS_PATH, userProjectDir } from "./paths.js";

const MARKER = join(DATA_DIR, ".legacy-migrated");

/**
 * One-time copy of pre-Yolont state that lived in the install dir (local/data/, and per-project
 * conventions/<slug>.md + zones/<slug>.*) into the user dirs. Copies, never moves, so a failed
 * run loses nothing. The marker stops it re-copying a file the user later deleted on purpose.
 * `host` = the GitLab host the old data belongs to (old data had no host); without it only
 * the DB and session cache move. Returns what was copied, for one log line.
 */
export function migrateLegacyState(host: string | undefined, installRoot = INSTALL_ROOT): string[] {
  if (existsSync(MARKER)) return [];
  const copied: string[] = [];
  mkdirSync(DATA_DIR, { recursive: true });

  const legacyDb = join(installRoot, "local", "data", "pr-score.db");
  if (existsSync(legacyDb) && !existsSync(DB_PATH)) {
    // VACUUM INTO, not a file copy: consistent even with a live -wal file next to it.
    const src = new DatabaseSync(legacyDb);
    src.exec(`VACUUM INTO '${DB_PATH.replace(/'/g, "''")}'`);
    src.close();
    copied.push(DB_PATH);
  }
  const legacySessions = join(installRoot, "local", "data", "review-sessions.json");
  if (existsSync(legacySessions) && !existsSync(SESSIONS_PATH)) {
    copyFileSync(legacySessions, SESSIONS_PATH);
    copied.push(SESSIONS_PATH);
  }

  // Slugs are lossy ("a/b-c" and "a-b/c" collide), so map them back through the projects
  // the DB actually knows rather than guessing a path from a filename.
  if (host && existsSync(DB_PATH)) {
    const db = new DatabaseSync(DB_PATH);
    // An empty/foreign DB file (no schema yet) just means there's nothing to map.
    const hasProjects = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get();
    const projects = (hasProjects ? db.prepare("SELECT path_with_namespace FROM projects").all() : []) as { path_with_namespace: string }[];
    db.close();
    for (const { path_with_namespace: path } of projects) {
      const slug = slugifyProjectPath(path);
      const pairs: [string, string][] = [
        [join(installRoot, "conventions", `${slug}.md`), "conventions.md"],
        [join(installRoot, "zones", `${slug}.yaml`), "zones.yaml"],
        [join(installRoot, "zones", `${slug}.graph.json`), "zones.graph.json"],
      ];
      for (const [from, name] of pairs) {
        const to = join(userProjectDir(host, path), name);
        if (!existsSync(from) || existsSync(to)) continue;
        mkdirSync(userProjectDir(host, path), { recursive: true });
        copyFileSync(from, to);
        copied.push(to);
      }
    }
  }

  // No host = project files couldn't be placed yet; try again on a later run that has one.
  if (host) writeFileSync(MARKER, `${new Date().toISOString()}\n`);
  return copied;
}
