-- Faultgraph hosted share + rate-limit storage (PR11).
-- Run ONCE against the dedicated "faultgraph" Neon project (SQL editor or psql),
-- never against the Kachmo OS or Orbit projects.
--
-- Data policy: public GitHub scan results only. No local-folder scans, no
-- private repos, no raw source archives, no user accounts, no raw client IPs
-- (rate buckets key on an HMAC hash computed server-side).

CREATE TABLE IF NOT EXISTS faultline_shares (
  id              TEXT PRIMARY KEY,              -- 22-char base64url, 128-bit random
  repo            TEXT NOT NULL,                 -- "owner/repo", lowercased
  ref             TEXT NOT NULL,                 -- ref as requested (branch/tag/sha)
  commit_sha      TEXT,                          -- resolved immutable sha; NULL when unknown
  cache_key       TEXT,                          -- schema|repo|commit|limits; NULL = uncacheable
  payload         JSONB NOT NULL,                -- the serialized code graph, size-checked in app
  payload_bytes   INTEGER NOT NULL,
  source          TEXT NOT NULL DEFAULT 'github-public',
  scanner_version TEXT NOT NULL,
  schema_version  TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL           -- created_at + 30 days
);

-- Cache lookups only apply to immutable resolved commits; moving refs store NULL.
CREATE UNIQUE INDEX IF NOT EXISTS faultline_shares_cache_key
  ON faultline_shares (cache_key) WHERE cache_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS faultline_shares_expires_at
  ON faultline_shares (expires_at);

CREATE TABLE IF NOT EXISTS faultline_rate (
  bucket     TEXT PRIMARY KEY,                   -- e.g. scan|ip|<hmac>|h|2026112900
  n          INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL                -- bucket creation + 2 hours
);

CREATE INDEX IF NOT EXISTS faultline_rate_expires_at
  ON faultline_rate (expires_at);

-- Non-resetting hosted scan attempt budget. No sweep or TTL touches this table.
-- Re-open it only by hand, for example after Dev approves more attempts:
--   UPDATE faultline_budget SET n = 0 WHERE name = 'scan_total';
CREATE TABLE IF NOT EXISTS faultline_budget (
  name TEXT PRIMARY KEY,
  n    INTEGER NOT NULL
);
