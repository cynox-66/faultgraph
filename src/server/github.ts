import dns from 'node:dns';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { MAX_ZIP_ARCHIVE_BYTES } from './zipReader.js';

export const CODELOAD_HOST = 'codeload.github.com';
export const MAX_GITHUB_REDIRECTS = 3;
export const GITHUB_DOWNLOAD_TIMEOUT_MS = 25_000;
export const GITHUB_IDLE_SOCKET_TIMEOUT_MS = 10_000;

export const GITHUB_404_MESSAGE =
  'Not found, or the repository is private. Only public GitHub repositories can be scanned. For private code, scan a local folder.';
export const GITHUB_RATE_LIMIT_MESSAGE =
  'GitHub refused the request (rate limit). Try again later.';

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9._-]{1,100}$/;

export interface ParsedGitHubUrl {
  owner: string;
  repo: string;
  ref: string;
  canonicalUrl: string;
  codeloadUrl: string;
}

export class GitHubFetchError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Strictly validates a public GitHub repository URL (`https://github.com/<owner>/<repo>[/tree/<ref>]`).
 */
export function parseGitHubRepoUrl(rawInput: string): ParsedGitHubUrl {
  const raw = rawInput.trim();
  if (!raw || /[\x00-\x1f\x7f\s]/.test(raw)) {
    throw new GitHubFetchError(
      'INVALID_URL',
      'Enter a valid https://github.com/<owner>/<repo> URL.'
    );
  }

  // Reject percent-encoding, userinfo, query, fragment, or explicit ports anywhere before normalizing.
  if (raw.includes('%') || raw.includes('?') || raw.includes('#') || raw.includes('@')) {
    throw new GitHubFetchError(
      'INVALID_URL',
      'GitHub URL cannot contain encoded characters, credentials, queries, or fragments.'
    );
  }

  if (!raw.startsWith('https://github.com/')) {
    throw new GitHubFetchError(
      'INVALID_URL',
      'Only https://github.com/<owner>/<repo> URLs are accepted.'
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new GitHubFetchError('INVALID_URL', 'Malformed GitHub repository URL.');
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'github.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new GitHubFetchError(
      'INVALID_URL',
      'Only https://github.com/<owner>/<repo> URLs without ports or queries are accepted.'
    );
  }

  // Inspect path on the raw URL string after `https://github.com/` to prevent dot normalization tricks.
  const rawPath = raw.slice('https://github.com/'.length).replace(/\/+$/, '');
  const segments = rawPath.split('/');
  if (segments.length < 2) {
    throw new GitHubFetchError(
      'INVALID_URL',
      'GitHub URL must include both owner and repository name.'
    );
  }

  const owner = segments[0];
  let repo = segments[1];
  if (repo.endsWith('.git')) {
    repo = repo.slice(0, -4);
  }

  if (!OWNER_RE.test(owner)) {
    throw new GitHubFetchError('INVALID_URL', 'Invalid GitHub owner name.');
  }
  if (!REPO_RE.test(repo) || repo === '.' || repo === '..') {
    throw new GitHubFetchError('INVALID_URL', 'Invalid GitHub repository name.');
  }

  let ref = 'HEAD';
  if (segments.length === 2) {
    ref = 'HEAD';
  } else if (segments.length >= 4 && segments[2] === 'tree') {
    if (segments.length > 4) {
      throw new GitHubFetchError(
        'UNSUPPORTED_REF',
        'branch names with slashes are not supported; use a commit hash'
      );
    }
    const candidateRef = segments[3];
    if (!REF_RE.test(candidateRef) || candidateRef === '.' || candidateRef === '..') {
      throw new GitHubFetchError(
        'UNSUPPORTED_REF',
        'Invalid git ref in GitHub URL (use a single-segment tag/branch or 40-hex commit hash).'
      );
    }
    ref = candidateRef;
  } else {
    throw new GitHubFetchError(
      'INVALID_URL',
      'Supported formats: https://github.com/<owner>/<repo> or .../tree/<ref>.'
    );
  }

  const canonicalUrl = `https://github.com/${owner}/${repo}`;
  const codeloadUrl = `https://${CODELOAD_HOST}/${owner}/${repo}/zip/${ref}`;

  return { owner, repo, ref, canonicalUrl, codeloadUrl };
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isDisallowedIpv4(o: [number, number, number, number]): boolean {
  const [a, b] = o;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 shared CGNAT
  if (a === 192 && b === 0 && o[2] === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && o[2] === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && o[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && o[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved/broadcast (224/4 - 255/8)
  return false;
}

function expandIpv6ToWords(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);
  if (!clean.includes(':')) return null;

  // Handle trailing dotted IPv4 embedded in IPv6 (e.g., ::ffff:127.0.0.1)
  let work = clean;
  const lastColon = work.lastIndexOf(':');
  const tail = work.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4Octets(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dbl = work.split('::');
  if (dbl.length > 2) return null;

  const left = dbl[0] ? dbl[0].split(':') : [];
  const right = dbl.length === 2 && dbl[1] ? dbl[1].split(':') : [];
  const missing = dbl.length === 2 ? 8 - (left.length + right.length) : 0;
  if (dbl.length === 1 && left.length !== 8) return null;
  if (missing < 0) return null;

  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;

  const words: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

/**
 * Returns true if `ip` is loopback, unspecified, private, shared, link-local,
 * unique-local, multicast, IPv4-mapped/compatible IPv6 embedding a refused IPv4,
 * NAT64, or otherwise unparseable.
 */
export function isRefusedIpAddress(ip: string): boolean {
  const trimmed = ip.trim();
  if (net.isIPv4(trimmed)) {
    const o = parseIpv4Octets(trimmed);
    return !o || isDisallowedIpv4(o);
  }
  if (net.isIPv6(trimmed)) {
    const words = expandIpv6ToWords(trimmed);
    if (!words) return true;

    const allZeroExceptLast =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0;

    // :: (unspecified) and ::1 (loopback)
    if (allZeroExceptLast && words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
      return true;
    }

    // IPv4-compatible IPv6 ::w.x.y.z
    if (allZeroExceptLast && (words[6] !== 0 || words[7] > 1)) {
      const emb: [number, number, number, number] = [
        words[6] >>> 8,
        words[6] & 0xff,
        words[7] >>> 8,
        words[7] & 0xff,
      ];
      return isDisallowedIpv4(emb);
    }

    // IPv4-mapped IPv6 ::ffff:0:0/96 (also check 0000:0000:0000:0000:0000:ffff:x:y)
    if (
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0xffff
    ) {
      const emb: [number, number, number, number] = [
        words[6] >>> 8,
        words[6] & 0xff,
        words[7] >>> 8,
        words[7] & 0xff,
      ];
      return isDisallowedIpv4(emb);
    }

    // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
    if (
      words[0] === 0x0064 &&
      words[1] === 0xff9b &&
      ((words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) ||
        words[2] === 0x0001)
    ) {
      return true;
    }

    // Link-local fe80::/10
    if ((words[0] & 0xffc0) === 0xfe80) return true;
    // Unique-local fc00::/7
    if ((words[0] & 0xfe00) === 0xfc00) return true;
    // Multicast ff00::/8
    if ((words[0] & 0xff00) === 0xff00) return true;
    // Documentation 2001:db8::/32
    if (words[0] === 0x2001 && words[1] === 0x0db8) return true;

    return false;
  }
  return true;
}

export type LookupFn = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void
) => void;

/**
 * Connect-time DNS lookup wrapper passed directly to `https.request({ lookup })`.
 * Requests `all: true` and refuses the connection if ANY resolved address is disallowed,
 * eliminating TOCTOU / DNS-rebinding gaps.
 */
export function createSafeLookup(
  baseLookup: LookupFn = (h, opts, cb) => dns.lookup(h, opts, cb)
): (
  hostname: string,
  options: dns.LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void
) => void {
  return (hostname, options, callback) => {
    const allOpts: dns.LookupAllOptions = { ...options, all: true };
    baseLookup(hostname, allOpts, (err, addresses) => {
      if (err) {
        callback(err, []);
        return;
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        const e = new Error('DNS lookup returned no addresses.') as NodeJS.ErrnoException;
        e.code = 'ENOTFOUND';
        callback(e, []);
        return;
      }
      for (const entry of addresses) {
        if (isRefusedIpAddress(entry.address)) {
          const e = new Error(
            'Resolved destination address is not a permitted public address.'
          ) as NodeJS.ErrnoException;
          e.code = 'ERR_SSRF_BLOCKED';
          callback(e, []);
          return;
        }
      }
      if (options.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    });
  };
}

export interface ArchiveTransportRequest {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  idleTimeoutMs: number;
  signal: AbortSignal;
}

export type ArchiveTransport = (
  req: ArchiveTransportRequest
) => Promise<IncomingMessage | { statusCode?: number; headers: Record<string, string | string[] | undefined>; destroy: () => void; on: (ev: string, cb: (...args: unknown[]) => void) => unknown }>;

export function defaultArchiveTransport(req: ArchiveTransportRequest): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const parsed = new URL(req.url);
    const clientReq = https.request(
      {
        protocol: 'https:',
        hostname: parsed.hostname,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: req.headers,
        rejectUnauthorized: true,
        lookup: createSafeLookup() as unknown as typeof dns.lookup,
      },
      (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        resolve(res);
      }
    );

    const onAbort = () => {
      clientReq.destroy(new GitHubFetchError('ABORTED', 'Scan cancelled.', 499));
    };
    if (req.signal.aborted) {
      onAbort();
      return;
    }
    req.signal.addEventListener('abort', onAbort, { once: true });

    clientReq.setTimeout(req.idleTimeoutMs, () => {
      clientReq.destroy(
        new GitHubFetchError('TIMEOUT', 'Download timed out waiting for GitHub.', 504)
      );
    });

    clientReq.on('error', (err) => {
      req.signal.removeEventListener('abort', onAbort);
      fail(err instanceof Error ? err : new Error(String(err)));
    });
    clientReq.on('close', () => {
      req.signal.removeEventListener('abort', onAbort);
    });

    clientReq.end();
  });
}

function validateRedirectLocation(locationHeader: string | string[] | undefined): string {
  const raw = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
  if (!raw || typeof raw !== 'string') {
    throw new GitHubFetchError('BAD_REDIRECT', 'GitHub returned a redirect with no Location.', 502);
  }
  let target: URL;
  try {
    target = new URL(raw, `https://${CODELOAD_HOST}/`);
  } catch {
    throw new GitHubFetchError('BAD_REDIRECT', 'Invalid redirect location from GitHub.', 502);
  }
  if (
    target.protocol !== 'https:' ||
    target.hostname !== CODELOAD_HOST ||
    target.port !== '' ||
    target.username !== '' ||
    target.password !== ''
  ) {
    throw new GitHubFetchError(
      'BAD_REDIRECT',
      'GitHub redirected outside https://codeload.github.com.',
      502
    );
  }
  return target.toString();
}

export interface FetchGitHubArchiveOptions {
  transport?: ArchiveTransport;
  signal?: AbortSignal;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  maxBytes?: number;
}

/**
 * Downloads the zip archive for a parsed public GitHub repo using node:https with:
 * - connect-time IP pinning (`createSafeLookup`)
 * - manual redirect validation (at most 3, https + codeload.github.com only)
 * - 50 MiB streamed byte limit (destroys socket immediately on exceed)
 * - 25 s total download timeout and 10 s idle socket timeout
 * Copies received chunks once into a single exact-size ArrayBuffer for zero-copy worker transfer
 * (peak memory during this single copy is ~2x the compressed download size).
 */
export async function fetchGitHubArchive(
  parsed: ParsedGitHubUrl,
  options: FetchGitHubArchiveOptions = {}
): Promise<{ arrayBuffer: ArrayBuffer; bytes: number }> {
  const transport = options.transport ?? defaultArchiveTransport;
  const timeoutMs = options.timeoutMs ?? GITHUB_DOWNLOAD_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? GITHUB_IDLE_SOCKET_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_ZIP_ARCHIVE_BYTES;

  const controller = new AbortController();
  let timedOut = false;
  let userAborted = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onOuterAbort = () => {
    userAborted = true;
    controller.abort();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      throw new GitHubFetchError('CANCELLED', 'Scan cancelled.', 499);
    }
    options.signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  try {
    let currentUrl = parsed.codeloadUrl;
    for (let redirectCount = 0; redirectCount <= MAX_GITHUB_REDIRECTS; redirectCount++) {
      const res = await transport({
        url: currentUrl,
        headers: {
          'User-Agent': 'Faultgraph-CodeMap/0.1',
          Accept: 'application/zip, application/octet-stream',
          'Accept-Encoding': 'identity',
        },
        timeoutMs,
        idleTimeoutMs,
        signal: controller.signal,
      });

      const status = res.statusCode ?? 0;
      if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
        res.destroy();
        if (redirectCount >= MAX_GITHUB_REDIRECTS) {
          throw new GitHubFetchError('TOO_MANY_REDIRECTS', 'GitHub returned too many redirects.', 502);
        }
        currentUrl = validateRedirectLocation(res.headers.location);
        continue;
      }

      if (status === 404) {
        res.destroy();
        throw new GitHubFetchError('NOT_FOUND', GITHUB_404_MESSAGE, 404);
      }
      if (status === 403 || status === 429) {
        res.destroy();
        throw new GitHubFetchError('RATE_LIMITED', GITHUB_RATE_LIMIT_MESSAGE, 429);
      }
      if (status !== 200) {
        res.destroy();
        throw new GitHubFetchError(
          'UPSTREAM_ERROR',
          `GitHub returned unexpected status ${status}.`,
          502
        );
      }

      // Stream chunks up to maxBytes, then copy once into an exact-size ArrayBuffer and drop chunks.
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      await new Promise<void>((resolve, reject) => {
        let done = false;
        const finishErr = (err: Error) => {
          if (done) return;
          done = true;
          reject(err);
        };

        const onStreamAbort = () => {
          res.destroy();
          if (userAborted) {
            finishErr(new GitHubFetchError('CANCELLED', 'Scan cancelled.', 499));
          } else if (timedOut) {
            finishErr(new GitHubFetchError('TIMEOUT', 'Download from GitHub timed out after 25s.', 504));
          } else {
            finishErr(new GitHubFetchError('ABORTED', 'Download aborted.', 500));
          }
        };

        if (controller.signal.aborted) {
          onStreamAbort();
          return;
        }
        controller.signal.addEventListener('abort', onStreamAbort, { once: true });

        res.on('data', (rawChunk: unknown) => {
          if (done) return;
          const chunk = Buffer.isBuffer(rawChunk)
            ? rawChunk
            : Buffer.from(rawChunk as Uint8Array);
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            done = true;
            controller.signal.removeEventListener('abort', onStreamAbort);
            res.destroy();
            reject(
              new GitHubFetchError(
                'ARCHIVE_TOO_LARGE',
                `Repository archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB download limit.`,
                413
              )
            );
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          controller.signal.removeEventListener('abort', onStreamAbort);
          if (done) return;
          done = true;
          resolve();
        });

        res.on('error', (err: unknown) => {
          controller.signal.removeEventListener('abort', onStreamAbort);
          finishErr(err instanceof Error ? err : new Error(String(err)));
        });
      });

      const arrayBuffer = new ArrayBuffer(totalBytes);
      const view = new Uint8Array(arrayBuffer);
      let offset = 0;
      for (let i = 0; i < chunks.length; i++) {
        view.set(chunks[i], offset);
        offset += chunks[i].byteLength;
      }
      chunks.length = 0;

      return { arrayBuffer, bytes: totalBytes };
    }

    throw new GitHubFetchError('TOO_MANY_REDIRECTS', 'GitHub returned too many redirects.', 502);
  } catch (err) {
    if (err instanceof GitHubFetchError) {
      throw err;
    }
    if (userAborted) {
      throw new GitHubFetchError('CANCELLED', 'Scan cancelled.', 499);
    }
    if (timedOut) {
      throw new GitHubFetchError('TIMEOUT', 'Download from GitHub timed out after 25s.', 504);
    }
    const code = (err as { code?: string })?.code ?? '';
    if (code === 'ERR_SSRF_BLOCKED') {
      throw new GitHubFetchError(
        'SSRF_BLOCKED',
        'Resolved GitHub address was rejected as non-public.',
        502
      );
    }
    throw new GitHubFetchError(
      'FETCH_FAILED',
      err instanceof Error ? err.message : 'Failed to download repository archive.',
      502
    );
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onOuterAbort);
    }
  }
}
