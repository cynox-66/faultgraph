import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { scrubPublicText } from '../code/allowedRoots.js';
import { CODE_LIMITS, defaultGraphLimits } from '../code/limits.js';
import { sanitizeDisplayText } from '../code/validate.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  fetchGitHubArchive,
  GitHubFetchError,
  parseGitHubRepoUrl,
  type ArchiveTransport,
} from './github.js';
import { attachServerNoticesToGraph } from './notices.js';
import type { WorkerScanInput, WorkerScanOutput } from './worker.js';
import { prepareZipArchive } from './zipReader.js';

/**
 * Hosted (serverless) public GitHub scan adapter. Public repositories only, same-origin only.
 * Local-folder scanning does not exist here. The origin check is CSRF hygiene, not authentication.
 * All limits below are deliberately lower than the local companion server's.
 */
export const HOSTED_LIMITS = {
  maxBodyBytes: 2 * 1024,
  maxArchiveBytes: 25 * 1024 * 1024,
  maxDeclaredUncompressedBytes: 100 * 1024 * 1024,
  /** Cumulative ACTUAL inflated bytes (declared sizes can lie); enforced before each inflate. */
  maxInflateBudgetBytes: 48 * 1024 * 1024,
  maxZipEntries: 10_000,
  downloadTimeoutMs: 20_000,
  scanDeadlineMs: 25_000,
  workerWallTimeoutMs: 30_000,
  maxResponseBytes: 8 * 1024 * 1024,
  maxConcurrentScans: 1,
} as const;

export interface RateDecision {
  ok: boolean;
  retryAfterSeconds?: number;
  /** Set when the event-wide total attempt budget is spent. No retry is promised. */
  budgetExhausted?: boolean;
}

/**
 * Abuse gate called once per scan request, before any download. `durable` states whether the
 * counter is shared across serverless instances. A non-durable gate is best effort only.
 * An implementation that cannot reach its store must return { ok: false } (fail closed).
 */
export interface RateGate {
  durable: boolean;
  check(clientKey: string): Promise<RateDecision>;
}

/**
 * Server-side share storage. Only this module calls create, and only once per admitted, successful
 * public scan. There is no endpoint that lets a caller write a share. Reads are rate limited.
 */
export interface ShareBackend {
  create(input: {
    repo: string;
    ref: string;
    commitSha: string | null;
    graphJson: string;
  }): Promise<{ id: string; expiresAt?: string } | null>;
  get(id: string): Promise<{ payloadJson: string; repo: string; expiresAt: string } | null>;
  checkRead(clientKey: string): Promise<RateDecision>;
}

const MAX_SHARE_READ_BYTES = 4 * 1024 * 1024;

export interface HostedOptions {
  /** Durable share storage. When absent, /api/share is 404 and capabilities.share is false. */
  shares?: ShareBackend;
  /** Kill switch. When false the scanner answers 503 SCANNER_DISABLED. */
  githubEnabled: boolean;
  /** Exact host names (no scheme) this deployment answers for. Never taken from the Host header. */
  allowedHosts: readonly string[];
  /** Required unless allowNonDurableGate is true. */
  gate?: RateGate;
  allowNonDurableGate?: boolean;
  version?: string;
  workerScriptPath?: string;
  githubTransport?: ArchiveTransport;
  workerWallTimeoutMs?: number;
  scanDeadlineMs?: number;
  logFn?: (line: string) => void;
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function baseHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extra?: Record<string, string>): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  baseHeaders(res);
  for (const [k, v] of Object.entries(extra ?? {})) res.setHeader(k, v);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(Buffer.byteLength(body, 'utf8')));
  res.end(body);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extra?: Record<string, string>
): void {
  sendJson(
    res,
    status,
    { error: { code, message: scrubPublicText(sanitizeDisplayText(message, 260)) } },
    extra
  );
}

function readBodyBounded(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (e: HttpError) => {
      if (settled) return;
      settled = true;
      reject(e);
    };
    req.on('data', (raw: unknown) => {
      if (settled) return;
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.pause();
        fail(new HttpError(413, 'BODY_TOO_LARGE', 'Request body is too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          reject(new HttpError(400, 'INVALID_BODY', 'Request JSON must be an object.'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON.'));
      }
    });
    req.on('error', () => fail(new HttpError(400, 'READ_ERROR', 'Failed to read request body.')));
  });
}

/** Strips scheme/port/case so env values like "https://x.vercel.app" and "x.vercel.app" both work. */
export function normalizeHost(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
}

/**
 * Hosts come from Vercel system env vars and an explicit allow list env var, never from the request.
 */
export function allowedHostsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  for (const key of [
    'VERCEL_PROJECT_PRODUCTION_URL',
    'VERCEL_URL',
    'VERCEL_BRANCH_URL',
    'FAULTLINE_ALLOWED_HOSTS',
  ]) {
    const v = env[key];
    if (!v) continue;
    for (const part of v.split(',')) {
      const h = normalizeHost(part);
      if (h) out.add(h);
    }
  }
  return [...out];
}

/** Client key source for rate limiting. Documented platform headers only, never an arbitrary one. */
export function clientAddress(req: IncomingMessage): string {
  const candidates = [header(req, 'x-vercel-forwarded-for'), header(req, 'x-real-ip')];
  for (const c of candidates) {
    const first = c?.split(',')[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  return '';
}

/** Best-effort per-instance limiter. Not durable. Only usable when explicitly allowed. */
export function createMemoryGate(perMinute = 3): RateGate {
  const hits = new Map<string, number[]>();
  return {
    durable: false,
    async check(key: string): Promise<RateDecision> {
      const now = Date.now();
      const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= perMinute) {
        hits.set(key, recent);
        return { ok: false, retryAfterSeconds: 30 };
      }
      recent.push(now);
      hits.set(key, recent);
      if (hits.size > 5000) hits.clear();
      return { ok: true };
    },
  };
}

function defaultWorkerScriptPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.js');
}

function runKillableWorker(
  workerScript: string,
  input: WorkerScanInput,
  transfer: ArrayBuffer[],
  wallMs: number,
  signal: AbortSignal
): Promise<WorkerScanOutput> {
  return new Promise((resolve) => {
    let settled = false;
    let worker: Worker | null = null;
    let timer: NodeJS.Timeout | null = null;
    const finish = (out: WorkerScanOutput) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (worker) void worker.terminate();
      resolve(out);
    };
    const onAbort = () =>
      finish({ ok: false, code: 'CANCELLED', message: 'Scan cancelled.', statusCode: 499 });
    try {
      worker = new Worker(workerScript, {
        workerData: input,
        transferList: transfer,
        resourceLimits: { maxOldGenerationSizeMb: 1024, maxYoungGenerationSizeMb: 64 },
      });
    } catch {
      finish({
        ok: false,
        code: 'SCANNER_UNAVAILABLE',
        message: 'The scanner could not start on this deployment.',
        statusCode: 503,
      });
      return;
    }
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(
      () =>
        finish({
          ok: false,
          code: 'WORKER_TIMEOUT',
          message: 'The scan took too long and was stopped.',
          statusCode: 504,
        }),
      wallMs
    );
    worker.on('message', (msg: unknown) => {
      const m = msg as WorkerScanOutput;
      if (m && typeof m === 'object' && typeof m.ok === 'boolean') finish(m);
      else
        finish({
          ok: false,
          code: 'WORKER_PROTOCOL_ERROR',
          message: 'The scan stopped unexpectedly.',
          statusCode: 500,
        });
    });
    worker.on('error', (err: unknown) => {
      const code = (err as { code?: string })?.code ?? '';
      finish({
        ok: false,
        code: code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'OUT_OF_MEMORY' : 'WORKER_ERROR',
        message:
          code === 'ERR_WORKER_OUT_OF_MEMORY'
            ? 'The scan used too much memory and was stopped.'
            : 'The scan stopped unexpectedly.',
        statusCode: 500,
      });
    });
    worker.on('exit', () => {
      finish({
        ok: false,
        code: 'NO_RESULT',
        message: 'The scan stopped unexpectedly.',
        statusCode: 500,
      });
    });
  });
}

/** Writes the JSON in bounded chunks so the response is streamed, never one large buffer write. */
function streamJson(res: ServerResponse, json: string, extra?: Record<string, string>): void {
  baseHeaders(res);
  for (const [k, v] of Object.entries(extra ?? {})) res.setHeader(k, v);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const buf = Buffer.from(json, 'utf8');
  const step = 64 * 1024;
  for (let i = 0; i < buf.length; i += step) {
    res.write(buf.subarray(i, i + step));
  }
  res.end();
}

export function createHostedHandler(
  options: HostedOptions
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const allowedHosts = new Set(options.allowedHosts.map(normalizeHost).filter(Boolean));
  const workerScript = options.workerScriptPath ?? defaultWorkerScriptPath();
  const wallMs = options.workerWallTimeoutMs ?? HOSTED_LIMITS.workerWallTimeoutMs;
  const deadlineMs = options.scanDeadlineMs ?? HOSTED_LIMITS.scanDeadlineMs;
  const log = options.logFn ?? ((line: string) => process.stderr.write(`${line}\n`));
  const gateReady =
    options.gate !== undefined && (options.gate.durable || options.allowNonDurableGate === true);
  const githubOn = options.githubEnabled && gateReady && allowedHosts.size > 0;
  let activeScans = 0;

  const hostOk = (req: IncomingMessage): boolean => {
    const h = header(req, 'host');
    return h !== undefined && allowedHosts.has(normalizeHost(h));
  };

  const originOk = (req: IncomingMessage, required: boolean): boolean => {
    const origin = header(req, 'origin');
    if (origin === undefined) return !required;
    let host: string;
    try {
      const u = new URL(origin);
      if (u.protocol !== 'https:') return false;
      host = u.host.toLowerCase();
    } catch {
      return false;
    }
    return allowedHosts.has(host);
  };

  return async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const reqPath = (req.url ?? '/').split('?')[0];

    if (!hostOk(req)) {
      sendError(res, 403, 'FORBIDDEN_HOST', 'Invalid host.');
      return;
    }

    if (reqPath === '/api/capabilities') {
      if (method !== 'GET') {
        sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', { Allow: 'GET' });
        return;
      }
      const limits = defaultGraphLimits();
      sendJson(res, 200, {
        served: true,
        hosted: true,
        local_roots: [],
        github: githubOn,
        share: options.shares !== undefined,
        limits: {
          ...limits,
          scan_deadline_ms: deadlineMs,
          max_archive_bytes: HOSTED_LIMITS.maxArchiveBytes,
          max_serialized_bytes: HOSTED_LIMITS.maxResponseBytes,
        },
        version: options.version ?? '0.1.0',
      });
      return;
    }

    if (reqPath.startsWith('/api/share/') && options.shares) {
      const id = reqPath.slice('/api/share/'.length);
      if (method !== 'GET') {
        sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', { Allow: 'GET' });
        return;
      }
      if (!/^[A-Za-z0-9_-]{10,64}$/.test(id)) {
        sendError(res, 404, 'NOT_FOUND', 'Share not found or expired.');
        return;
      }
      const readClient = clientAddress(req);
      if (!readClient) {
        sendError(res, 400, 'CLIENT_UNIDENTIFIED', 'The request could not be attributed to a client.');
        return;
      }
      try {
        const rd = await options.shares.checkRead(readClient);
        if (!rd.ok) {
          sendError(res, 429, 'RATE_LIMITED', 'Too many requests. Try again shortly.', {
            'Retry-After': String(rd.retryAfterSeconds ?? 60),
          });
          return;
        }
        const found = await options.shares.get(id);
        if (!found) {
          sendError(res, 404, 'NOT_FOUND', 'Share not found or expired.');
          return;
        }
        if (Buffer.byteLength(found.payloadJson, 'utf8') > MAX_SHARE_READ_BYTES) {
          sendError(res, 500, 'SHARE_INVALID', 'This share cannot be shown.');
          return;
        }
        streamJson(res, found.payloadJson, {
          'X-Faultline-Share-Expires': found.expiresAt,
          'X-Faultline-Share-Repo': found.repo,
        });
      } catch {
        sendError(res, 503, 'SCANNER_UNAVAILABLE', 'Saved results are temporarily unavailable.', {
          'Retry-After': '30',
        });
      }
      return;
    }

    if (reqPath !== '/api/scan/github') {
      sendError(res, 404, 'NOT_FOUND', 'Resource not found.');
      return;
    }
    if (method !== 'POST') {
      sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', { Allow: 'POST' });
      return;
    }

    const site = header(req, 'sec-fetch-site');
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      sendError(res, 403, 'FORBIDDEN_FETCH_SITE', 'Cross-site request rejected.');
      return;
    }
    if (!originOk(req, true)) {
      sendError(res, 403, 'FORBIDDEN_ORIGIN', 'Invalid origin.');
      return;
    }
    const ct = header(req, 'content-type')?.toLowerCase().split(';')[0]?.trim();
    if (ct !== 'application/json') {
      sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.');
      return;
    }
    const declared = Number(header(req, 'content-length') ?? '0');
    if (Number.isFinite(declared) && declared > HOSTED_LIMITS.maxBodyBytes) {
      sendError(res, 413, 'BODY_TOO_LARGE', 'Request body is too large.');
      return;
    }

    if (!githubOn) {
      sendError(res, 503, 'SCANNER_DISABLED', 'Public scanning is switched off on this deployment.');
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readBodyBounded(req, HOSTED_LIMITS.maxBodyBytes);
    } catch (e) {
      if (e instanceof HttpError) sendError(res, e.statusCode, e.code, e.message);
      else sendError(res, 400, 'BAD_REQUEST', 'Invalid request body.');
      return;
    }

    let parsed;
    try {
      parsed = parseGitHubRepoUrl(typeof body.url === 'string' ? body.url : '');
    } catch (e) {
      if (e instanceof GitHubFetchError) sendError(res, e.statusCode, e.code, e.message);
      else sendError(res, 400, 'INVALID_URL', 'Invalid GitHub repository URL.');
      return;
    }

    const client = clientAddress(req);
    if (!client) {
      sendError(res, 400, 'CLIENT_UNIDENTIFIED', 'The request could not be attributed to a client.');
      return;
    }
    let decision: RateDecision;
    try {
      decision = await options.gate!.check(client);
    } catch {
      sendError(res, 503, 'SCANNER_UNAVAILABLE', 'The scanner is temporarily unavailable. Try again later.', {
        'Retry-After': '30',
      });
      return;
    }
    if (!decision.ok && decision.budgetExhausted) {
      sendError(res, 429, 'BUDGET_EXHAUSTED', 'The public scan budget for this event is used up. Saved results and local scanning still work.');
      return;
    }
    if (!decision.ok) {
      const retry = String(decision.retryAfterSeconds ?? 60);
      sendError(res, 429, 'RATE_LIMITED', 'Too many scans right now. Try again shortly.', {
        'Retry-After': retry,
      });
      return;
    }

    if (activeScans >= HOSTED_LIMITS.maxConcurrentScans) {
      sendError(res, 503, 'BUSY', 'The scanner is busy. Try again in a moment.', {
        'Retry-After': '10',
      });
      return;
    }
    activeScans += 1;

    const started = Date.now();
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.on('close', onClose);
    const target = `${parsed.owner}/${parsed.repo}`;

    try {
      let fetched: { arrayBuffer: ArrayBuffer; bytes: number };
      try {
        fetched = await fetchGitHubArchive(parsed, {
          transport: options.githubTransport,
          signal: abort.signal,
          maxBytes: HOSTED_LIMITS.maxArchiveBytes,
          timeoutMs: HOSTED_LIMITS.downloadTimeoutMs,
        });
      } catch (e) {
        if (e instanceof GitHubFetchError) sendError(res, e.statusCode, e.code, e.message);
        else sendError(res, 502, 'FETCH_FAILED', 'Failed to download repository archive.');
        return;
      }
      if (abort.signal.aborted) return;

      // Central-directory check only (no inflate): refuse oversized expansions before any scan memory is used.
      try {
        const archive = prepareZipArchive(Buffer.from(fetched.arrayBuffer));
        let declaredTotal = 0;
        for (const entry of archive.entries) declaredTotal += entry.uncompressedSize;
        if (
          archive.entries.length > HOSTED_LIMITS.maxZipEntries ||
          declaredTotal > HOSTED_LIMITS.maxDeclaredUncompressedBytes
        ) {
          sendError(res, 413, 'ARCHIVE_TOO_LARGE', 'This repository is too large for the hosted scanner.');
          return;
        }
      } catch {
        sendError(res, 400, 'INVALID_ARCHIVE', 'The repository archive could not be read.');
        return;
      }

      const input: WorkerScanInput = {
        kind: 'github',
        archiveBuffer: fetched.arrayBuffer,
        owner: parsed.owner,
        repo: parsed.repo,
        ref: parsed.ref,
        canonicalUrl: parsed.canonicalUrl,
        deadlineMs,
        maxInflateBudgetBytes: HOSTED_LIMITS.maxInflateBudgetBytes,
      };
      const out = await runKillableWorker(
        workerScript,
        input,
        [fetched.arrayBuffer],
        wallMs,
        abort.signal
      );
      if (res.writableEnded || abort.signal.aborted) return;
      if (!out.ok) {
        log(`[hosted] target=${target} ms=${Date.now() - started} status=error code=${out.code}`);
        sendError(res, out.statusCode ?? 500, out.code, out.message);
        return;
      }

      let json: string;
      let files = 0;
      try {
        const envelope = attachServerNoticesToGraph(out.graph, out.notices);
        files = envelope.graph.stats.files;
        json = JSON.stringify(envelope);
      } catch {
        sendError(res, 500, 'VALIDATION_FAILED', 'Codegraph validation failed.');
        return;
      }
      if (
        Buffer.byteLength(json, 'utf8') > HOSTED_LIMITS.maxResponseBytes ||
        Buffer.byteLength(json, 'utf8') > CODE_LIMITS.maxSerializedBytes
      ) {
        sendError(
          res,
          413,
          'GRAPH_TOO_LARGE',
          'The resulting map is too large for the hosted scanner. Scan it locally instead.'
        );
        return;
      }
      log(`[hosted] target=${target} files=${files} ms=${Date.now() - started} status=ok`);
      let shareHeaders: Record<string, string> | undefined;
      if (options.shares) {
        try {
          const commit = out.graph.source?.commit;
          const made = await options.shares.create({
            repo: target,
            ref: parsed.ref,
            commitSha: typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit) ? commit : null,
            graphJson: json,
          });
          if (made && /^[A-Za-z0-9_-]{10,64}$/.test(made.id)) {
            shareHeaders = { 'X-Faultline-Share': made.id };
            // Expiry comes from the saved row, never computed here. Cache hits keep their original expiry.
            const exp = made.expiresAt;
            if (typeof exp === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(exp) && Number.isFinite(Date.parse(exp))) {
              shareHeaders['X-Faultline-Share-Expires'] = exp;
            }
          }
        } catch {
          // A failed save never fails the scan; the result simply has no share link.
        }
      }
      streamJson(res, json, shareHeaders);
    } finally {
      res.off('close', onClose);
      activeScans -= 1;
    }
  };
}
