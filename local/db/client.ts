import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = join(__dirname, "schema.sql");
export const DEFAULT_DB_PATH = join(__dirname, "..", "data", "pr-score.db");

/**
 * node:sqlite (built into Node 22+), not better-sqlite3 — the native better-sqlite3
 * binding segfaulted on this machine (prebuild/ABI mismatch unrelated to this project),
 * while node:sqlite is compiled into the exact Node binary running it, so there's no
 * separate native binary to mismatch. One less native dependency either way.
 */
export function openDb(dbPath: string = DEFAULT_DB_PATH): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(readFileSync(SCHEMA_PATH, "utf8"));
  migrate(db);
  return db;
}

/**
 * `CREATE TABLE IF NOT EXISTS` (above) only affects brand-new databases — an existing
 * local/data/pr-score.db predates a column added later needs it added in place. Kept as
 * plain, additive `ALTER TABLE ... ADD COLUMN` steps (SQLite has no real migration
 * framework and this DB is a local cache, not something to over-engineer for).
 */
function migrate(db: DatabaseSync): void {
  const insightsCols = db.prepare("PRAGMA table_info(insights)").all() as { name: string }[];
  if (!insightsCols.some((c) => c.name === "project_id")) {
    db.exec("ALTER TABLE insights ADD COLUMN project_id INTEGER REFERENCES projects (id)");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_insights_project ON insights (project_id)");

  const correctionsCols = db.prepare("PRAGMA table_info(corrections)").all() as { name: string }[];
  if (!correctionsCols.some((c) => c.name === "corrected_note")) {
    db.exec("ALTER TABLE corrections ADD COLUMN corrected_note TEXT");
  }
}
