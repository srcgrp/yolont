-- id is Yolont's own key (what every project_id column references). A project is identified
-- on its forge by (forge_host, forge_project_id): GitLab's numeric id / GitHub's repo id, as
-- text. Pre-Yolont rows used the GitLab id as `id` and get their host stamped on first run;
-- until then forge_host is NULL. Unique index is created in migrate() (columns may be new).
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  path_with_namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  forge_host TEXT,
  forge_project_id TEXT
);

-- Unused since authors became (host, username): the list is derived from merge_requests +
-- projects (repo.ts listAuthors). Left in place so old DBs need no migration.
CREATE TABLE IF NOT EXISTS authors (
  username TEXT PRIMARY KEY,
  name TEXT
);

CREATE TABLE IF NOT EXISTS merge_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  mr_iid INTEGER NOT NULL,
  author_username TEXT NOT NULL,
  sha TEXT NOT NULL,
  title TEXT NOT NULL,
  merged_at TEXT,
  source TEXT NOT NULL CHECK (source IN ('backfill', 'live')),
  mined_discussions_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (project_id, mr_iid)
);

CREATE TABLE IF NOT EXISTS human_review_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_request_id INTEGER NOT NULL REFERENCES merge_requests (id),
  author_username TEXT NOT NULL,
  body TEXT NOT NULL,
  file TEXT,
  line INTEGER,
  created_at TEXT NOT NULL,
  -- the forge note id (NULL for rows mined before it was kept); dedupes re-fetches, follows edits
  note_id INTEGER,
  -- set once someone added this comment to memory from the panel
  insight_id INTEGER REFERENCES insights (id)
);

CREATE INDEX IF NOT EXISTS idx_human_review_comments_mr ON human_review_comments (merge_request_id);

CREATE TABLE IF NOT EXISTS scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_request_id INTEGER NOT NULL REFERENCES merge_requests (id),
  scored_at TEXT NOT NULL,
  final_score INTEGER NOT NULL,
  category_scores_json TEXT NOT NULL,
  findings_json TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('llm_backfill', 'llm_live')),
  model_used TEXT,
  -- size multiplier applied to finding penalties (see rubric volume_scaling); 1 for pre-scaling rows
  volume_factor REAL NOT NULL DEFAULT 1,
  -- machine category scores + weights before corrections (see refreshScores); NULL for old rows
  base_json TEXT,
  -- what kind of change (src/changeType.ts): feature, bugfix, refactor, …; NULL = not classified
  change_type TEXT,
  -- findings verification dropped (PRD 03), with the voters' reasons; local only, NULL = none/off
  rejected_json TEXT,
  UNIQUE (merge_request_id, source)
);

CREATE TABLE IF NOT EXISTS corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_request_id INTEGER NOT NULL REFERENCES merge_requests (id),
  category TEXT,
  original_score INTEGER NOT NULL,
  corrected_score INTEGER NOT NULL,
  reason TEXT NOT NULL,
  corrected_note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_corrections_mr ON corrections (merge_request_id);

CREATE TABLE IF NOT EXISTS insights (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_username TEXT,
  -- git host the insight belongs to (repo.ts backfillInsightHosts fills older rows)
  host TEXT,
  project_id INTEGER REFERENCES projects (id),
  category TEXT,
  insight_text TEXT NOT NULL,
  evidence_mr_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_insights_author ON insights (author_username);
-- idx_insights_project is created in db/client.ts's migrate(), after project_id is
-- guaranteed to exist (an existing DB predating this column doesn't have it yet here).

-- One row per finding posted as its own inline GitLab discussion thread (see
-- local/review/interactiveReview.ts), so a later `sync-replies` run knows which
-- discussion maps to which finding and can skip our own note when reading replies.
CREATE TABLE IF NOT EXISTS finding_discussions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_request_id INTEGER NOT NULL REFERENCES merge_requests (id),
  discussion_id TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  issue TEXT NOT NULL,
  file TEXT,
  line INTEGER,
  posted_note_id INTEGER NOT NULL,
  -- Our single vote/tag decision reply on this thread (local/review/syncDecision.ts),
  -- edited in place on every change so the thread shows only the latest decision.
  decision_note_id INTEGER,
  decision_sync_error TEXT,
  -- NULL = posted from this machine; else the memory repo it was imported from (read-only here:
  -- no decision notes are posted on someone else's thread)
  origin TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (merge_request_id, file, line, issue)
);

CREATE INDEX IF NOT EXISTS idx_finding_discussions_mr ON finding_discussions (merge_request_id);

-- A contributor's reply on a finding_discussions thread, pulled back by `sync-replies`
-- and fed into local/memory/distill.ts alongside corrections.
CREATE TABLE IF NOT EXISTS finding_responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_discussion_id INTEGER NOT NULL REFERENCES finding_discussions (id),
  note_id INTEGER NOT NULL UNIQUE,
  author_username TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_finding_responses_discussion ON finding_responses (finding_discussion_id);

-- One row per finding surfaced by a score (see local/db/repo.ts upsertFindingsForScore),
-- giving each finding a stable id so votes/tags can attach to it. Dedupe key matches
-- finding_discussions above — a finding reappearing across a re-review keeps its id.
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_request_id INTEGER NOT NULL REFERENCES merge_requests (id),
  category TEXT,
  severity TEXT NOT NULL,
  issue TEXT NOT NULL,
  file TEXT,
  line INTEGER,
  -- 'important' | 'nit' from verification; NULL = not tiered (verification off, older rows)
  tier TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (merge_request_id, file, line, issue)
);
CREATE INDEX IF NOT EXISTS idx_findings_mr ON findings (merge_request_id);

CREATE TABLE IF NOT EXISTS finding_votes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id INTEGER NOT NULL UNIQUE REFERENCES findings (id),
  vote TEXT NOT NULL CHECK (vote IN ('up', 'down')),
  note TEXT NOT NULL,
  correction_id INTEGER REFERENCES corrections (id),
  insight_id INTEGER REFERENCES insights (id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS finding_tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id INTEGER NOT NULL REFERENCES findings (id),
  tag TEXT NOT NULL CHECK (tag IN (
    'technical-debt', 'security', 'performance', 'bug-risk', 'breaking-change',
    'missing-tests', 'style', 'documentation', 'duplication', 'accessibility', 'danger-zone'
  )),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (finding_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_finding_tags_finding ON finding_tags (finding_id);
CREATE INDEX IF NOT EXISTS idx_finding_tags_tag ON finding_tags (tag);

-- One row per performance zone a reviewed MR touched. Informational
-- only — never feeds the score. A re-review upserts; the human vote survives it.
CREATE TABLE IF NOT EXISTS zone_hits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_request_id INTEGER NOT NULL REFERENCES merge_requests (id),
  zone_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('red', 'amber', 'green')),
  files_json TEXT NOT NULL,
  impact TEXT CHECK (impact IN ('none', 'low', 'high')),
  verdict TEXT,
  vote TEXT CHECK (vote IN ('up', 'down')),
  vote_note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (merge_request_id, zone_id)
);
CREATE INDEX IF NOT EXISTS idx_zone_hits_mr ON zone_hits (merge_request_id);

-- Team sync: which uids this DB has written to a source, so an export only deletes a shared
-- file for a row that was really deleted here (a fresh DB must not wipe the team repo).
CREATE TABLE IF NOT EXISTS sync_exported (
  uid TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  path TEXT NOT NULL
);
