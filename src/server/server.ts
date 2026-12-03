import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  resolveAllowedRoots,
  resolveAllowedSubpath,
  scrubPublicText,
} from '../code/allowedRoots.js';
import { CODE_LIMITS, defaultGraphLimits } from '../code/limits.js';
import type { CodeGraph } from '../code/types.js';
import { sanitizeDisplayText } from '../code/validate.js';
import {
  fetchGitHubArchive,
  GitHubFetchError,
  parseGitHubRepoUrl,
  type ArchiveTransport,
} from './github.js';
import { attachServerNoticesToGraph, type ServerEnvelope } from './notices.js';
import type { WorkerScanInput, WorkerScanOutput } from './worker.js';

export const DEFAULT_SERVER_PORT = 4173;
export const MAX_POST_BODY_BYTES = 16 * 1024; // 16 KiB
export const WORKER_WALL_TIMEOUT_MS = 65_000;

export const PAGE_CSP_HEADER =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export interface AllowedRootEntry {
  id: string;
  label: string;
  realPath: string;
}

export interface CompanionServerOptions {
  port?: number;
  htmlTemplate: string;
  allowedRoots?: string[];
  githubEnabled?: boolean;
  version?: string;
  workerScriptPath?: string;
  workerTimeoutMs?: number;
  scanDeadlineMs?: number;
  githubTransport?: ArchiveTransport;
  logFn?: (line: string) => void;
}

export interface CompanionServerHandle {
  server: http.Server;
  port: number;
  token: string;
  baseUrl: string;
  allowedRoots: Array<{ id: string; label: string }>;
  close: () => Promise<void>;
}

interface ActiveScanState {
  cancelled: boolean;
  abortController: AbortController;
  cancelActive: (code: string, message: string, statusCode: number) => void;
}

function defaultWorkerScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, 'worker.js');
}

export function injectTokenMeta(html: string, token: string): string {
  const meta = `<meta name="faultline-token" content="${token}" />`;
  const headOpen = /<head[^>]*>/i.exec(html);
  if (headOpen) {
    const idx = headOpen.index + headOpen[0].length;
    return `${html.slice(0, idx)}\n    ${meta}${html.slice(idx)}`;
  }
  return `${meta}\n${html}`;
}

function buildUniqueRootEntries(rawRoots: readonly string[]): AllowedRootEntry[] {
  const realRoots = resolveAllowedRoots(rawRoots);
  const labelCounts = new Map<string, number>();
  const entries: AllowedRootEntry[] = [];

  for (let i = 0; i < realRoots.length; i++) {
    const realPath = realRoots[i];
    const base = sanitizeDisplayText(path.basename(realPath) || 'root', 80);
    const count = (labelCounts.get(base) ?? 0) + 1;
    labelCounts.set(base, count);
    const label = count === 1 ? base : `${base} (${count})`;
    entries.push({
      id: `r${i}`,
      label,
      realPath,
    });
  }
  return entries;
}

function tokensMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function setCommonSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  setCommonSecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(body);
}

function sendErrorJson(
  res: ServerResponse,
  statusCode: number,
  code: string,
  message: string
): void {
  sendJson(res, statusCode, {
    error: {
      code,
      message: scrubPublicText(sanitizeDisplayText(message, 260)),
    },
  });
}

function readJsonBodyBounded(
  req: IncomingMessage,
  maxBytes: number = MAX_POST_BODY_BYTES
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (statusCode: number, code: string, message: string) => {
      if (settled) return;
      settled = true;
      reject(new HttpRequestError(statusCode, code, message));
    };

    req.on('data', (rawChunk: unknown) => {
      if (settled) return;
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk as Uint8Array);
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.pause();
        fail(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 16 KiB limit.');
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: unknown;
      try {
        parsed = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        reject(new HttpRequestError(400, 'INVALID_JSON', 'Request body is not valid JSON.'));
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        reject(new HttpRequestError(400, 'INVALID_BODY', 'Request JSON must be an object.'));
        return;
      }
      resolve(parsed as Record<string, unknown>);
    });

    req.on('error', () => {
      fail(400, 'READ_ERROR', 'Failed to read request body.');
    });
  });
}

class HttpRequestError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export async function startCompanionServer(
  options: CompanionServerOptions
): Promise<CompanionServerHandle> {
  const token = randomBytes(32).toString('hex');
  const htmlWithToken = injectTokenMeta(options.htmlTemplate, token);
  const rootEntries = buildUniqueRootEntries(options.allowedRoots ?? []);
  const rootById = new Map<string, AllowedRootEntry>(rootEntries.map((r) => [r.id, r]));
  const githubEnabled = options.githubEnabled ?? true;
  const version = options.version ?? '0.1.0';
  const workerScript = options.workerScriptPath ?? defaultWorkerScriptPath();
  const workerTimeoutMs = options.workerTimeoutMs ?? WORKER_WALL_TIMEOUT_MS;
  const scanDeadlineMs = options.scanDeadlineMs ?? CODE_LIMITS.scanDeadlineMs;
  const logFn =
    options.logFn ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });

  let activeScan: ActiveScanState | null = null;
  let boundPort = options.port ?? DEFAULT_SERVER_PORT;

  const isAllowedHostHeader = (hostHeader: string | undefined): boolean => {
    if (!hostHeader) return false;
    return hostHeader === `127.0.0.1:${boundPort}` || hostHeader === `localhost:${boundPort}`;
  };

  const isAllowedOriginHeader = (originHeader: string | undefined): boolean => {
    if (originHeader === undefined) return true;
    return (
      originHeader === `http://127.0.0.1:${boundPort}` ||
      originHeader === `http://localhost:${boundPort}`
    );
  };

  const runWorkerScan = async (
    task: WorkerScanInput,
    transferList: ArrayBuffer[],
    scanState: ActiveScanState
  ): Promise<WorkerScanOutput> => {
    return new Promise<WorkerScanOutput>((resolve) => {
      let settled = false;
      let worker: Worker | null = null;
      let timer: NodeJS.Timeout | null = null;

      const finish = (out: WorkerScanOutput) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(out);
      };

      try {
        worker = new Worker(workerScript, {
          workerData: task,
          transferList,
          resourceLimits: {
            maxOldGenerationSizeMb: 1024,
            maxYoungGenerationSizeMb: 64,
          },
        });
      } catch (err: unknown) {
        finish({
          ok: false,
          code: 'WORKER_START_FAILED',
          message: err instanceof Error ? err.message : 'Could not start scan worker.',
          statusCode: 500,
        });
        return;
      }

      scanState.cancelActive = (code: string, message: string, statusCode: number) => {
        scanState.cancelled = true;
        if (worker) {
          void worker.terminate();
        }
        finish({ ok: false, code, message, statusCode });
      };

      if (scanState.cancelled) {
        void worker.terminate();
        finish({ ok: false, code: 'CANCELLED', message: 'Scan cancelled.', statusCode: 499 });
        return;
      }

      timer = setTimeout(() => {
        if (worker) {
          void worker.terminate();
        }
        finish({
          ok: false,
          code: 'WORKER_TIMEOUT',
          message: 'Scan reached the 65-second limit and was stopped.',
          statusCode: 504,
        });
      }, workerTimeoutMs);

      worker.on('message', (msg: unknown) => {
        const resMsg = msg as WorkerScanOutput;
        if (resMsg && typeof resMsg === 'object' && typeof resMsg.ok === 'boolean') {
          finish(resMsg);
        } else {
          finish({
            ok: false,
            code: 'WORKER_PROTOCOL_ERROR',
            message: 'The scan stopped unexpectedly.',
            statusCode: 500,
          });
        }
      });

      worker.on('error', (err: unknown) => {
        const errCode = (err as { code?: string })?.code ?? '';
        if (errCode === 'ERR_WORKER_OUT_OF_MEMORY') {
          finish({
            ok: false,
            code: 'OUT_OF_MEMORY',
            message: 'The scan used too much memory and was stopped.',
            statusCode: 500,
          });
          return;
        }
        finish({
          ok: false,
          code: 'WORKER_ERROR',
          message: 'The scan stopped unexpectedly.',
          statusCode: 500,
        });
      });

      worker.on('exit', (exitCode) => {
        if (!settled) {
          finish({
            ok: false,
            code: exitCode === 0 ? 'NO_RESULT' : 'WORKER_CRASHED',
            message: 'The scan stopped unexpectedly.',
            statusCode: 500,
          });
        }
      });
    });
  };

  const handleScanRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    kind: 'local' | 'github'
  ): Promise<void> => {
    const startMs = Date.now();
    let targetLabel: string = kind;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBodyBounded(req, MAX_POST_BODY_BYTES);
    } catch (err: unknown) {
      if (err instanceof HttpRequestError) {
        sendErrorJson(res, err.statusCode, err.code, err.message);
        return;
      }
      sendErrorJson(res, 400, 'BAD_REQUEST', 'Invalid request body.');
      return;
    }

    if (kind === 'github' && !githubEnabled) {
      sendErrorJson(res, 403, 'GITHUB_DISABLED', 'GitHub URL scanning is disabled on this server.');
      return;
    }

    if (activeScan !== null) {
      sendErrorJson(res, 409, 'BUSY', 'A scan is already running.');
      return;
    }

    const abortController = new AbortController();
    const scanState: ActiveScanState = {
      cancelled: false,
      abortController,
      cancelActive: () => {
        scanState.cancelled = true;
        abortController.abort();
      },
    };
    activeScan = scanState;

    const onResponseClose = () => {
      if (!res.writableEnded) {
        scanState.cancelActive('CLIENT_DISCONNECTED', 'Client disconnected during scan.', 499);
      }
    };
    res.on('close', onResponseClose);

    try {
      let workerInput: WorkerScanInput;
      let transferList: ArrayBuffer[] = [];

      if (kind === 'local') {
        const rootId = typeof body.root_id === 'string' ? body.root_id : '';
        const subpath = typeof body.subpath === 'string' ? body.subpath : undefined;
        const entry = rootById.get(rootId);
        if (!entry) {
          sendErrorJson(
            res,
            400,
            'INVALID_ROOT',
            rootEntries.length === 0
              ? 'Local folder scanning is disabled (no allowed root configured).'
              : 'Unknown root_id.'
          );
          return;
        }
        let resolved: { targetReal: string; rootLabel: string };
        try {
          resolved = resolveAllowedSubpath(entry.realPath, subpath);
        } catch (err: unknown) {
          sendErrorJson(
            res,
            400,
            'INVALID_SUBPATH',
            err instanceof Error ? err.message : 'Invalid subfolder.'
          );
          return;
        }
        targetLabel = resolved.rootLabel;
        workerInput = {
          kind: 'local',
          realRoot: resolved.targetReal,
          rootLabel: resolved.rootLabel,
          deadlineMs: scanDeadlineMs,
        };
      } else {
        const rawUrl = typeof body.url === 'string' ? body.url : '';
        let parsedUrl;
        try {
          parsedUrl = parseGitHubRepoUrl(rawUrl);
        } catch (err: unknown) {
          if (err instanceof GitHubFetchError) {
            sendErrorJson(res, err.statusCode, err.code, err.message);
            return;
          }
          sendErrorJson(res, 400, 'INVALID_URL', 'Invalid GitHub repository URL.');
          return;
        }
        targetLabel = `${parsedUrl.owner}/${parsedUrl.repo}`;

        let fetched: { arrayBuffer: ArrayBuffer; bytes: number };
        try {
          fetched = await fetchGitHubArchive(parsedUrl, {
            transport: options.githubTransport,
            signal: abortController.signal,
          });
        } catch (err: unknown) {
          if (err instanceof GitHubFetchError) {
            sendErrorJson(res, err.statusCode, err.code, err.message);
            return;
          }
          sendErrorJson(res, 502, 'FETCH_FAILED', 'Failed to download repository archive.');
          return;
        }

        if (scanState.cancelled || res.writableEnded) {
          sendErrorJson(res, 499, 'CANCELLED', 'Scan cancelled.');
          return;
        }

        workerInput = {
          kind: 'github',
          archiveBuffer: fetched.arrayBuffer,
          owner: parsedUrl.owner,
          repo: parsedUrl.repo,
          ref: parsedUrl.ref,
          canonicalUrl: parsedUrl.canonicalUrl,
          deadlineMs: scanDeadlineMs,
        };
        transferList = [fetched.arrayBuffer];
      }

      const workerRes = await runWorkerScan(workerInput, transferList, scanState);
      if (!workerRes.ok) {
        const elapsedMs = Date.now() - startMs;
        logFn(`[serve] kind=${kind} target=${targetLabel} files=0 edges=0 ms=${elapsedMs} status=error code=${workerRes.code}`);
        sendErrorJson(
          res,
          workerRes.statusCode ?? 500,
          workerRes.code,
          workerRes.message
        );
        return;
      }

      let envelope: ServerEnvelope;
      try {
        envelope = attachServerNoticesToGraph(workerRes.graph, workerRes.notices);
        const serializedBytes = Buffer.byteLength(JSON.stringify(envelope.graph), 'utf8');
        if (serializedBytes > CODE_LIMITS.maxSerializedBytes) {
          sendErrorJson(
            res,
            413,
            'GRAPH_TOO_LARGE',
            'Resulting codegraph exceeds the 25 MiB limit.'
          );
          return;
        }
      } catch (err: unknown) {
        sendErrorJson(
          res,
          500,
          'VALIDATION_FAILED',
          err instanceof Error ? err.message : 'Codegraph validation failed.'
        );
        return;
      }

      const elapsedMs = Date.now() - startMs;
      const c = workerRes.counters;
      const counterStr = c
        ? ` inflate=${c.inflate_calls} mismatch=${c.size_mismatch} corrupt=${c.corrupt} budget_refused=${c.budget_refused}`
        : '';
      logFn(
        `[serve] kind=${kind} target=${targetLabel} files=${envelope.graph.stats.files} edges=${envelope.graph.stats.edges} ms=${elapsedMs} status=ok${counterStr}`
      );

      sendJson(res, 200, envelope);
    } finally {
      res.off('close', onResponseClose);
      if (activeScan === scanState) {
        activeScan = null;
      }
    }
  };

  const server = http.createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const hostHeader = req.headers.host;
    if (!isAllowedHostHeader(hostHeader)) {
      sendErrorJson(res, 403, 'FORBIDDEN_HOST', 'Invalid Host header.');
      return;
    }

    const rawOrigin = Array.isArray(req.headers.origin)
      ? req.headers.origin[0]
      : req.headers.origin;
    if (!isAllowedOriginHeader(rawOrigin)) {
      sendErrorJson(res, 403, 'FORBIDDEN_ORIGIN', 'Invalid Origin header.');
      return;
    }

    const reqPath = (req.url ?? '/').split('?')[0];

    if (method === 'GET') {
      if (reqPath === '/') {
        setCommonSecurityHeaders(res);
        res.statusCode = 200;
        res.setHeader('Content-Security-Policy', PAGE_CSP_HEADER);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(htmlWithToken);
        return;
      }

      if (reqPath === '/api/capabilities') {
        sendJson(res, 200, {
          served: true,
          local_roots: rootEntries.map((r) => ({ id: r.id, label: r.label })),
          github: githubEnabled,
          limits: defaultGraphLimits(),
          version,
        });
        return;
      }

      if (
        reqPath === '/api/scan/local' ||
        reqPath === '/api/scan/github' ||
        reqPath === '/api/scan/cancel'
      ) {
        sendErrorJson(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        return;
      }

      sendErrorJson(res, 404, 'NOT_FOUND', 'Resource not found.');
      return;
    }

    if (method === 'POST') {
      const isScanPost =
        reqPath === '/api/scan/local' ||
        reqPath === '/api/scan/github' ||
        reqPath === '/api/scan/cancel';

      if (!isScanPost) {
        if (reqPath === '/' || reqPath === '/api/capabilities') {
          sendErrorJson(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
          return;
        }
        sendErrorJson(res, 404, 'NOT_FOUND', 'Resource not found.');
        return;
      }

      const secFetchSite = Array.isArray(req.headers['sec-fetch-site'])
        ? req.headers['sec-fetch-site'][0]
        : req.headers['sec-fetch-site'];
      if (
        secFetchSite !== undefined &&
        secFetchSite !== 'same-origin' &&
        secFetchSite !== 'none'
      ) {
        sendErrorJson(res, 403, 'FORBIDDEN_FETCH_SITE', 'Cross-site POST rejected.');
        return;
      }

      const providedToken = Array.isArray(req.headers['x-faultline-token'])
        ? req.headers['x-faultline-token'][0]
        : req.headers['x-faultline-token'];
      if (!tokensMatch(providedToken, token)) {
        sendErrorJson(res, 403, 'INVALID_TOKEN', 'Missing or invalid request token.');
        return;
      }

      const contentType = Array.isArray(req.headers['content-type'])
        ? req.headers['content-type'][0]
        : req.headers['content-type'];
      if (!contentType || !contentType.toLowerCase().split(';')[0].trim().startsWith('application/json')) {
        sendErrorJson(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.');
        return;
      }

      if (reqPath === '/api/scan/cancel') {
        void readJsonBodyBounded(req, MAX_POST_BODY_BYTES)
          .then(() => {
            if (activeScan) {
              activeScan.cancelActive('CANCELLED', 'Scan cancelled by user.', 499);
              sendJson(res, 200, { cancelled: true });
            } else {
              sendJson(res, 200, { cancelled: false });
            }
          })
          .catch((err: unknown) => {
            if (err instanceof HttpRequestError) {
              sendErrorJson(res, err.statusCode, err.code, err.message);
            } else {
              sendErrorJson(res, 400, 'BAD_REQUEST', 'Invalid request body.');
            }
          });
        return;
      }

      void handleScanRequest(req, res, reqPath === '/api/scan/local' ? 'local' : 'github');
      return;
    }

    sendErrorJson(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        boundPort = addr.port;
      }
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(boundPort, '127.0.0.1');
  });

  return {
    server,
    port: boundPort,
    token,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    allowedRoots: rootEntries.map((r) => ({ id: r.id, label: r.label })),
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (activeScan) {
          activeScan.cancelActive('SERVER_CLOSING', 'Server shutting down.', 503);
        }
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}
