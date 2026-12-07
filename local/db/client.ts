import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DB_PATH, INSTALL_ROOT } from "../paths.js";
import { backfillInsightHosts } from "./repo.js";
// From INSTALL_ROOT, not this file: in the published bundle this code lives in dist/cli.js.
const SCHEMA_PATH = join(INSTALL_ROOT, "local", "db", "schema.sql");
export const DEFAULT_DB_PATH = DB_PATH;

/**
 * node:sqlite (built into Node 22+), not better-sqlite3 — the native better-sqlite3
 * binding segfaulted on this machine (prebuild/ABI mismatch unrelated to this project),
 * while node:sqlite is compiled into the exact Node binary running it, so there's no
 * separate native binary to mismatch. One less native dependency either way.
 */
export function openDb(dbPath: string = DEFAULT_DB_PATH): DatabaseSync {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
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
export const SYNCED_TABLES = ["scores", "corrections", "insights", "finding_votes", "finding_tags"] as const;

function migrate(db: DatabaseSync): void {
  const projectCols = db.prepare("PRAGMA table_info(projects)").all() as { name: string }[];
  if (!projectCols.some((c) => c.name === "forge_host")) {
    db.exec("ALTER TABLE projects ADD COLUMN forge_host TEXT");
    db.exec("ALTER TABLE projects ADD COLUMN forge_project_id TEXT");
    // Pre-Yolont: id was the GitLab project id.
    db.exec("UPDATE projects SET forge_project_id = CAST(id AS TEXT)");
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_forge ON projects (forge_host, forge_project_id)");

  const insightsCols = db.prepare("PRAGMA table_info(insights)").all() as { name: string }[];
  if (!insightsCols.some((c) => c.name === "project_id")) {
    db.exec("ALTER TABLE insights ADD COLUMN project_id INTEGER REFERENCES projects (id)");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_insights_project ON insights (project_id)");
  if (!insightsCols.some((c) => c.name === "host")) {
    db.exec("ALTER TABLE insights ADD COLUMN host TEXT");
  }

  const correctionsCols = db.prepare("PRAGMA table_info(corrections)").all() as { name: string }[];
  if (!correctionsCols.some((c) => c.name === "corrected_note")) {
    db.exec("ALTER TABLE corrections ADD COLUMN corrected_note TEXT");
  }

  const discussionCols = db.prepare("PRAGMA table_info(finding_discussions)").all() as { name: string }[];
  if (!discussionCols.some((c) => c.name === "decision_note_id")) {
    db.exec("ALTER TABLE finding_discussions ADD COLUMN decision_note_id INTEGER");
    db.exec("ALTER TABLE finding_discussions ADD COLUMN decision_sync_error TEXT");
  }
  if (!discussionCols.some((c) => c.name === "origin")) {
    db.exec("ALTER TABLE finding_discussions ADD COLUMN origin TEXT");
  }

  const scoresCols = db.prepare("PRAGMA table_info(scores)").all() as { name: string }[];
  if (!scoresCols.some((c) => c.name === "volume_factor")) {
    db.exec("ALTER TABLE scores ADD COLUMN volume_factor REAL NOT NULL DEFAULT 1");
  }
  if (!scoresCols.some((c) => c.name === "base_json")) {
    db.exec("ALTER TABLE scores ADD COLUMN base_json TEXT");
  }
  if (!scoresCols.some((c) => c.name === "change_type")) {
    db.exec("ALTER TABLE scores ADD COLUMN change_type TEXT");
  }
  if (!scoresCols.some((c) => c.name === "rejected_json")) {
    db.exec("ALTER TABLE scores ADD COLUMN rejected_json TEXT");
  }
  const commentCols = db.prepare("PRAGMA table_info(human_review_comments)").all() as { name: string }[];
  if (!commentCols.some((c) => c.name === "note_id")) {
    db.exec("ALTER TABLE human_review_comments ADD COLUMN note_id INTEGER");
    db.exec("ALTER TABLE human_review_comments ADD COLUMN insight_id INTEGER REFERENCES insights (id)");
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_human_review_comments_note ON human_review_comments (merge_request_id, note_id) WHERE note_id IS NOT NULL");
  const findingsCols = db.prepare("PRAGMA table_info(findings)").all() as { name: string }[];
  if (!findingsCols.some((c) => c.name === "tier")) {
    db.exec("ALTER TABLE findings ADD COLUMN tier TEXT");
  }

  widenFindingTagsCheck(db); // rebuilds finding_tags from schema.sql, so the sync columns come after
  // Memory repos: uid = the record's id in a team data repo, origin = the source a
  // row was imported from (NULL = made here).
  for (const table of SYNCED_TABLES) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === "uid")) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN uid TEXT`);
      db.exec(`ALTER TABLE ${table} ADD COLUMN origin TEXT`);
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_uid ON ${table} (uid) WHERE uid IS NOT NULL`);
  }

  backfillFindings(db);
  backfillInsightHosts(db);
}

/**
 * SQLite can't ALTER a CHECK constraint, so a DB created before 'danger-zone' was a valid
 * tag rejects it forever. Rebuild finding_tags once (rows copied as-is) when its stored
 * DDL predates that tag.
 */
function widenFindingTagsCheck(db: DatabaseSync): void {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'finding_tags'").get() as { sql: string };
  if (sql.includes("'danger-zone'")) return;
  const createSql = readFileSync(SCHEMA_PATH, "utf8").match(/CREATE TABLE IF NOT EXISTS finding_tags \([\s\S]*?\n\);/)![0];
  // SQLite's documented table-rebuild procedure: FKs off (only settable outside a transaction).
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec("BEGIN");
  try {
    db.exec("ALTER TABLE finding_tags RENAME TO finding_tags_old");
    db.exec(createSql);
    db.exec("INSERT INTO finding_tags (id, finding_id, tag, created_at) SELECT id, finding_id, tag, created_at FROM finding_tags_old");
    db.exec("DROP TABLE finding_tags_old");
    db.exec("CREATE INDEX IF NOT EXISTS idx_finding_tags_finding ON finding_tags (finding_id)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_finding_tags_tag ON finding_tags (tag)");
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

/**
 * One-time backfill: the `findings` table didn't exist before this feature, so MRs scored
 * prior to it have no rows there. Guarded on `findings` being empty so this only ever runs
 * once — after that, `upsertFindingsForScore` is the sole writer.
 */
function backfillFindings(db: DatabaseSync): void {
  const { count } = db.prepare("SELECT COUNT(*) AS count FROM findings").get() as { count: number };
  if (count > 0) return;

  const scores = db.prepare("SELECT merge_request_id, findings_json FROM scores").all() as {
    merge_request_id: number;
    findings_json: string;
  }[];
  const insert = db.prepare(
    `INSERT INTO findings (merge_request_id, category, severity, issue, file, line)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (merge_request_id, file, line, issue) DO NOTHING`,
  );
  for (const s of scores) {
    const findings = JSON.parse(s.findings_json) as {
      category?: string;
      severity: string;
      issue: string;
      file?: string;
      line?: number;
    }[];
    for (const f of findings) {
      insert.run(s.merge_request_id, f.category ?? null, f.severity, f.issue, f.file ?? null, f.line ?? null);
    }
  }
}
