/**
 * Neon-backed persistence for hosted Faultgraph scans (PR11).
 *
 * Stores ONLY results of public GitHub scans: the serialized code graph,
 * provenance (repo, ref, resolved commit, scanner/schema versions) and
 * expiry. Never local-folder scans, never private repos, never raw source
 * archives, never user accounts. Reads are anonymous: anyone with the
 * unguessable share id can load the graph; there is no listing endpoint.
 *
 * The module is database-driver agnostic: every function takes a `Sql`
 * query function, so tests run against a scripted fake and the Neon
 * wiring (createNeonSql in neonClient.ts) stays a thin adapter.
 *
 * Failure contract: storage errors throw StoreUnavailableError. The scan
 * itself never fails because a share could not be saved; the hosted API
 * reports share status as a separate field of a successful scan envelope.
 * Rate-limit checks are the one fail-closed path: when the counter store
 * is unreachable, new hosted scans are rejected until it recovers.
 */
import crypto from 'node:crypto';

/** Bump when the stored payload shape or cache semantics change; part of every cache key. */
export const STORE_SCHEMA_VERSION = 'faultline-share/1';

/** Shares expire 30 days after creation; reads check expiry, writes sweep opportunistically. */
export const SHARE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Minute/hour rate buckets live 2 hours past creation; they are only meaningful within their window anyway. */
export const RATE_ROW_TTL_MS = 2 * 60 * 60 * 1000;

/** Day buckets must outlive their window, or a 2-hour sweep would silently reset the daily budget. */
export const RATE_DAY_ROW_TTL_MS = 48 * 60 * 60 * 1000;

/** A share is refused above this serialized size. The graph is never truncated to fit. */
export const MAX_SHARE_PAYLOAD_BYTES = 4 * 1024 * 1024;

/**
 * SOFT aggregate caps with a wide safety margin under the Neon free tier. Eviction runs in the
 * same statement as the insert but concurrent writers do not see each other, so this is NOT a hard
 * cap. Real bound: every created share consumed one scan attempt from the total budget below, so
 * storage can never exceed (total budget x MAX_SHARE_PAYLOAD_BYTES) even under concurrency.
 */
export const MAX_STORED_ROWS = 200;
export const MAX_STORED_BYTES = 128 * 1024 * 1024;

/**
 * Hosted rate budget (PROPOSED, pending final review). Counted in Neon so it is
 * durable across serverless instances. Counters count attempts, including
 * rejected ones: rejection only ever tightens the limit (fail-closed).
 */
export const SHARE_LIMITS = {
  scanPerIpPerMinute: 2,
  scanPerIpPerHour: 6,
  scanGlobalPerHour: 8,
  scanGlobalPerDay: 20,
  /**
   * Non-resetting total of scan ATTEMPTS (denied ones count), kept in faultline_budget, which no sweep
   * touches. Only an explicit manual reset re-opens it (see scripts/faultline-neon.sql).
   */
  scanGlobalTotal: 20,
  readPerIpPerMinute: 120,
} as const;

/** Minimal query interface: text with $1..$n placeholders, rows back as objects. */
export type Sql = (
  text: string,
  params?: readonly unknown[]
) => Promise<Array<Record<string, unknown>>>;

export class StoreUnavailableError extends Error {
  readonly code = 'STORE_UNAVAILABLE';

  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'StoreUnavailableError';
  }
}

export interface ShareStoreConfig {
  now?: () => Date;
  ttlMs?: number;
  maxPayloadBytes?: number;
  maxRows?: number;
  maxBytes?: number;
}

export interface CreateShareInput {
  /** "owner/repo"; normalized to lowercase for stable cache keys. */
  repo: string;
  /** The ref exactly as requested (branch, tag, or sha). */
  ref: string;
  /** Resolved immutable commit sha (40 lowercase hex) when known; moving refs stay uncached. */
  commitSha?: string | null;
  /** Serialized hosted limits signature, so a cap change never serves a stale cached graph. */
  limitsSignature: string;
  /** The serialized graph JSON; size-checked, never mutated. */
  graphJson: string;
  scannerVersion: string;
}

export type CreateShareResult =
  | { status: 'created'; id: string; path: string }
  | { status: 'cache_hit'; id: string; path: string }
  | { status: 'too_large'; payloadBytes: number; maxPayloadBytes: number };

export interface StoredShare {
  id: string;
  repo: string;
  ref: string;
  commitSha: string | null;
  scannerVersion: string;
  schemaVersion: string;
  createdAt: string;
  expiresAt: string;
  /** The stored graph as returned by the driver (jsonb). Opaque to this module. */
  payload: unknown;
}

export type RateDenyReason =
  | 'ip_minute'
  | 'ip_hour'
  | 'global_hour'
  | 'global_day'
  | 'global_total'
  | 'read_minute';

export type RateDecision =
  | { allowed: true }
  | { allowed: false; reason: RateDenyReason; retryAfterSeconds: number };

export interface RateLimitValues {
  scanPerIpPerMinute: number;
  scanPerIpPerHour: number;
  scanGlobalPerHour: number;
  scanGlobalPerDay: number;
  scanGlobalTotal: number;
  readPerIpPerMinute: number;
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const SHARE_ID_BYTES = 16; // 128 bits, base64url -> 22 chars

export function isFullCommitSha(value: string | null | undefined): value is string {
  return typeof value === 'string' && FULL_SHA_RE.test(value);
}

/** Unguessable share id: 128 random bits, URL-safe. */
export function newShareId(rand: () => Buffer = () => crypto.randomBytes(SHARE_ID_BYTES)): string {
  return rand().toString('base64url');
}

/** Public path for a share; the hosted API turns this into an absolute URL from its own origin. */
export function sharePath(id: string): string {
  return `/app/?share=${id}`;
}

export function normalizeRepo(repo: string): string {
  return repo.trim().toLowerCase();
}

/**
 * Cache key is only defined for an immutable resolved commit. A branch or tag
 * can move, so without the commit sha there is no cache read or write.
 */
export function buildCacheKey(
  repo: string,
  commitSha: string | null | undefined,
  limitsSignature: string,
  schemaVersion: string = STORE_SCHEMA_VERSION
): string | null {
  if (!isFullCommitSha(commitSha)) return null;
  return [schemaVersion, normalizeRepo(repo), commitSha, limitsSignature].join('|');
}

/** HMAC hash of a client IP: the raw address never reaches the database. */
export function hashClientIp(ip: string, salt: string): string {
  return crypto.createHmac('sha256', salt).update(ip, 'utf8').digest('base64url').slice(0, 32);
}

function utcMinuteStamp(d: Date): string {
  return d.toISOString().slice(0, 16).replace(/[-:T]/g, '');
}

function utcHourStamp(d: Date): string {
  return d.toISOString().slice(0, 13).replace(/[-T]/g, '');
}

function utcDayStamp(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

export function scanRateBucketKeys(ipHash: string, now: Date): {
  ipMinute: string;
  ipHour: string;
  globalHour: string;
  globalDay: string;
} {
  return {
    ipMinute: `scan|ip|${ipHash}|m|${utcMinuteStamp(now)}`,
    ipHour: `scan|ip|${ipHash}|h|${utcHourStamp(now)}`,
    globalHour: `scan|global|h|${utcHourStamp(now)}`,
    globalDay: `scan|global|d|${utcDayStamp(now)}`,
  };
}

export function readRateBucketKey(ipHash: string, now: Date): string {
  return `read|ip|${ipHash}|m|${utcMinuteStamp(now)}`;
}

function secondsUntilNextMinute(now: Date): number {
  return Math.max(1, 60 - now.getUTCSeconds());
}

function secondsUntilNextHour(now: Date): number {
  return Math.max(1, 3600 - now.getUTCMinutes() * 60 - now.getUTCSeconds());
}

function secondsUntilNextDay(now: Date): number {
  return Math.max(1, 86400 - now.getUTCHours() * 3600 - now.getUTCMinutes() * 60 - now.getUTCSeconds());
}

/**
 * One statement, atomic: expired counter rows are swept and all four counters
 * (ip-minute, ip-hour, global-hour, global-day) increment together before any
 * scan work. Sweeping on the rate path itself keeps denied/read keys from
 * accumulating without a separate writer. $5 expires short-window buckets
 * (now + 2h); $6 expires the day bucket (now + 48h).
 */
export const SCAN_RATE_STATEMENT = `WITH sweep AS (
  DELETE FROM faultline_rate WHERE expires_at <= now() RETURNING 1
), a AS (
  INSERT INTO faultline_rate (bucket, n, expires_at) VALUES ($1, 1, $5)
  ON CONFLICT (bucket) DO UPDATE SET n = faultline_rate.n + 1 RETURNING n
), b AS (
  INSERT INTO faultline_rate (bucket, n, expires_at) VALUES ($2, 1, $5)
  ON CONFLICT (bucket) DO UPDATE SET n = faultline_rate.n + 1 RETURNING n
), c AS (
  INSERT INTO faultline_rate (bucket, n, expires_at) VALUES ($3, 1, $5)
  ON CONFLICT (bucket) DO UPDATE SET n = faultline_rate.n + 1 RETURNING n
), d AS (
  INSERT INTO faultline_rate (bucket, n, expires_at) VALUES ($4, 1, $6)
  ON CONFLICT (bucket) DO UPDATE SET n = faultline_rate.n + 1 RETURNING n
), e AS (
  INSERT INTO faultline_budget (name, n) VALUES ('scan_total', 1)
  ON CONFLICT (name) DO UPDATE SET n = faultline_budget.n + 1 RETURNING n
)
SELECT (SELECT n FROM a) AS ip_minute, (SELECT n FROM b) AS ip_hour,
       (SELECT n FROM c) AS global_hour, (SELECT n FROM d) AS global_day,
       (SELECT n FROM e) AS global_total`;

export const READ_RATE_STATEMENT = `WITH sweep AS (
  DELETE FROM faultline_rate WHERE expires_at <= now() RETURNING 1
), r AS (
  INSERT INTO faultline_rate (bucket, n, expires_at) VALUES ($1, 1, $2)
  ON CONFLICT (bucket) DO UPDATE SET n = faultline_rate.n + 1 RETURNING n
)
SELECT n FROM r`;

async function run(sql: Sql, text: string, params: readonly unknown[]): Promise<Array<Record<string, unknown>>> {
  try {
    return await sql(text, params);
  } catch (err) {
    throw new StoreUnavailableError('Persistent store query failed.', err);
  }
}

export function decideScanRate(
  counts: { ipMinute: number; ipHour: number; globalHour: number; globalDay: number; globalTotal: number },
  limits: RateLimitValues,
  now: Date
): RateDecision {
  if (counts.globalTotal > limits.scanGlobalTotal) {
    // No retry time: this budget never resets by itself.
    return { allowed: false, reason: 'global_total', retryAfterSeconds: 86400 };
  }
  if (counts.ipMinute > limits.scanPerIpPerMinute) {
    return { allowed: false, reason: 'ip_minute', retryAfterSeconds: secondsUntilNextMinute(now) };
  }
  if (counts.ipHour > limits.scanPerIpPerHour) {
    return { allowed: false, reason: 'ip_hour', retryAfterSeconds: secondsUntilNextHour(now) };
  }
  if (counts.globalHour > limits.scanGlobalPerHour) {
    return { allowed: false, reason: 'global_hour', retryAfterSeconds: secondsUntilNextHour(now) };
  }
  if (counts.globalDay > limits.scanGlobalPerDay) {
    return { allowed: false, reason: 'global_day', retryAfterSeconds: secondsUntilNextDay(now) };
  }
  return { allowed: true };
}

/**
 * Fail-closed rate check for new hosted scans: increments ip-minute, ip-hour
 * and global-hour counters atomically BEFORE any scan work starts. Throws
 * StoreUnavailableError when the counter store is unreachable; the hosted API
 * rejects the scan in that case rather than running unguarded.
 */
export async function checkScanRate(
  sql: Sql,
  ipHash: string,
  limits: RateLimitValues = SHARE_LIMITS,
  now: Date = new Date()
): Promise<RateDecision> {
  const keys = scanRateBucketKeys(ipHash, now);
  const expiresAt = new Date(now.getTime() + RATE_ROW_TTL_MS).toISOString();
  const dayExpiresAt = new Date(now.getTime() + RATE_DAY_ROW_TTL_MS).toISOString();
  const rows = await run(sql, SCAN_RATE_STATEMENT, [
    keys.ipMinute,
    keys.ipHour,
    keys.globalHour,
    keys.globalDay,
    expiresAt,
    dayExpiresAt,
  ]);
  const row = rows[0] ?? {};
  return decideScanRate(
    {
      ipMinute: Number(row.ip_minute ?? 1),
      ipHour: Number(row.ip_hour ?? 1),
      globalHour: Number(row.global_hour ?? 1),
      globalDay: Number(row.global_day ?? 1),
      globalTotal: Number(row.global_total ?? 1),
    },
    limits,
    now
  );
}

/** Rate check for public share reads; much looser than scans but still bounded. */
export async function checkReadRate(
  sql: Sql,
  ipHash: string,
  limits: RateLimitValues = SHARE_LIMITS,
  now: Date = new Date()
): Promise<RateDecision> {
  const key = readRateBucketKey(ipHash, now);
  const expiresAt = new Date(now.getTime() + RATE_ROW_TTL_MS).toISOString();
  const rows = await run(sql, READ_RATE_STATEMENT, [key, expiresAt]);
  const n = Number(rows[0]?.n ?? 1);
  if (n > limits.readPerIpPerMinute) {
    return { allowed: false, reason: 'read_minute', retryAfterSeconds: secondsUntilNextMinute(now) };
  }
  return { allowed: true };
}

export const SHARE_CACHE_LOOKUP_STATEMENT =
  'SELECT id FROM faultline_shares WHERE cache_key = $1 AND expires_at > now()';

/**
 * Insert + eviction in ONE statement (one transaction). SOFT caps only: concurrent writers each see
 * the pre-statement snapshot, so a burst can overshoot by (concurrent writers x max payload) until
 * the next write corrects it. The hard bound is the scan attempt budget (see SHARE_LIMITS).
 * Caps: $11 max rows, $12 max bytes; $7 (this row's bytes) counts toward the
 * byte excess because data-modifying CTEs do not see each other's effects.
 */
export const SHARE_INSERT_STATEMENT = `WITH ins AS (
  INSERT INTO faultline_shares
    (id, repo, ref, commit_sha, cache_key, payload, payload_bytes, source, scanner_version, schema_version, expires_at)
  VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'github-public', $8, $9, $10)
  ON CONFLICT (cache_key) WHERE cache_key IS NOT NULL DO NOTHING
  RETURNING id
), evict_rows AS (
  DELETE FROM faultline_shares WHERE id IN (
    SELECT id FROM faultline_shares ORDER BY created_at ASC, id ASC
    LIMIT GREATEST(0, (SELECT count(*) FROM faultline_shares) + (SELECT count(*) FROM ins) - $11)
  ) RETURNING 1
), evict_bytes AS (
  DELETE FROM faultline_shares WHERE id IN (
    SELECT id FROM (
      SELECT id, payload_bytes, SUM(payload_bytes) OVER (ORDER BY created_at ASC, id ASC) AS running
      FROM faultline_shares
    ) t
    WHERE t.running - t.payload_bytes < GREATEST(0, (SELECT COALESCE(SUM(payload_bytes), 0) FROM faultline_shares) + $7 - $12)
  ) RETURNING 1
)
SELECT id FROM ins`;

export const SHARE_SELECT_STATEMENT = `SELECT id, repo, ref, commit_sha, scanner_version, schema_version, created_at, expires_at, payload
FROM faultline_shares WHERE id = $1 AND expires_at > now()`;

const SWEEP_EXPIRED_SHARES = 'DELETE FROM faultline_shares WHERE expires_at <= now()';

/**
 * Store a public-scan graph and return its share id. Refuses payloads above
 * the cap outright (status 'too_large'); the graph is never truncated.
 * Expired rows are swept before the cache lookup/insert (the unique cache_key
 * index still sees them), and the insert itself enforces the aggregate row
 * and byte caps atomically (see SHARE_INSERT_STATEMENT), so a flood of
 * shares cannot grow storage without bound.
 */
export async function createShare(
  sql: Sql,
  input: CreateShareInput,
  config: ShareStoreConfig = {}
): Promise<CreateShareResult> {
  const now = config.now?.() ?? new Date();
  const ttlMs = config.ttlMs ?? SHARE_TTL_MS;
  const maxPayloadBytes = config.maxPayloadBytes ?? MAX_SHARE_PAYLOAD_BYTES;
  const maxRows = config.maxRows ?? MAX_STORED_ROWS;
  const maxBytes = config.maxBytes ?? MAX_STORED_BYTES;

  const payloadBytes = Buffer.byteLength(input.graphJson, 'utf8');
  if (payloadBytes > maxPayloadBytes) {
    return { status: 'too_large', payloadBytes, maxPayloadBytes };
  }

  const repo = normalizeRepo(input.repo);
  const cacheKey = buildCacheKey(repo, input.commitSha ?? null, input.limitsSignature);

  // Expired rows must go before lookup/insert: the unique cache_key index still sees them.
  await run(sql, SWEEP_EXPIRED_SHARES, []);

  if (cacheKey) {
    const hit = await run(sql, SHARE_CACHE_LOOKUP_STATEMENT, [cacheKey]);
    const existing = hit[0]?.id;
    if (typeof existing === 'string') {
      return { status: 'cache_hit', id: existing, path: sharePath(existing) };
    }
  }

  const id = newShareId();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const inserted = await run(sql, SHARE_INSERT_STATEMENT, [
    id,
    repo,
    input.ref,
    isFullCommitSha(input.commitSha) ? input.commitSha : null,
    cacheKey,
    input.graphJson,
    payloadBytes,
    input.scannerVersion,
    STORE_SCHEMA_VERSION,
    expiresAt,
    maxRows,
    maxBytes,
  ]);

  const finalId = inserted[0]?.id;
  if (typeof finalId !== 'string') {
    // Lost an insert race on the same cache key; serve the winner.
    const hit = cacheKey ? await run(sql, SHARE_CACHE_LOOKUP_STATEMENT, [cacheKey]) : [];
    const existing = hit[0]?.id;
    if (typeof existing !== 'string') {
      throw new StoreUnavailableError('Share insert conflicted but no existing row was found.');
    }
    return { status: 'cache_hit', id: existing, path: sharePath(existing) };
  }

  return { status: 'created', id: finalId, path: sharePath(finalId) };
}

function toIso(v: unknown): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

/**
 * Load a share by id. Expired rows read as missing, independently of the
 * opportunistic write-time sweep.
 */
export async function getShare(sql: Sql, id: string): Promise<StoredShare | null> {
  if (!/^[A-Za-z0-9_-]{10,64}$/.test(id)) return null;
  const rows = await run(sql, SHARE_SELECT_STATEMENT, [id]);
  const row = rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    repo: String(row.repo),
    ref: String(row.ref),
    commitSha: row.commit_sha == null ? null : String(row.commit_sha),
    scannerVersion: String(row.scanner_version),
    schemaVersion: String(row.schema_version),
    createdAt: toIso(row.created_at),
    expiresAt: toIso(row.expires_at),
    payload: row.payload,
  };
}
