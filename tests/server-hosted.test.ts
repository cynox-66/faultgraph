import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import JSZip from 'jszip';
import type { ArchiveTransport } from '../src/server/github.js';
import {
  allowedHostsFromEnv,
  clientAddress,
  createHostedHandler,
  createMemoryGate,
  HOSTED_LIMITS,
  normalizeHost,
  type HostedOptions,
  type RateGate,
  type ShareBackend,
} from '../src/server/hosted.js';
import { validateCapabilitiesPayload } from '../src/m3/serverClient.js';
import { validateCodeGraph } from '../src/code/validate.js';

const HOST = 'faultline-test.example';

function transportFor(buf: Buffer): ArchiveTransport {
  return async () => {
    const ee = new EventEmitter() as EventEmitter & {
      statusCode?: number;
      headers: Record<string, string | undefined>;
      destroyed: boolean;
      destroy: () => void;
    };
    ee.statusCode = 200;
    ee.headers = {};
    ee.destroyed = false;
    ee.destroy = () => {
      ee.destroyed = true;
    };
    setImmediate(() => {
      ee.emit('data', buf);
      ee.emit('end');
    });
    return ee;
  };
}

const servers: http.Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

async function start(opts: Partial<HostedOptions>): Promise<number> {
  const handler = createHostedHandler({
    githubEnabled: true,
    allowedHosts: [HOST],
    logFn: () => {},
    ...opts,
  });
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as { port: number }).port;
}

function call(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      );
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const goodHeaders = {
  Host: HOST,
  'x-real-ip': '198.51.100.7',
  Origin: `https://${HOST}`,
  'Content-Type': 'application/json',
  'Sec-Fetch-Site': 'same-origin',
};
const scanBody = JSON.stringify({ url: 'https://github.com/acme/tiny' });
const allowGate = (): RateGate => createMemoryGate(100);

async function smallZip(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('tiny-HEAD/src/a.ts', 'export const a = 1;\n');
  zip.file('tiny-HEAD/src/b.ts', 'import { a } from "./a"; export const b = a;\n');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

describe('hosted public scanner adapter', () => {
  it('reports hosted capabilities with no local roots and github off without a gate', async () => {
    const port = await start({});
    const res = await call(port, 'GET', '/api/capabilities', { Host: HOST });
    assert.equal(res.status, 200);
    const j = JSON.parse(res.body) as Record<string, unknown>;
    assert.equal(j.served, true);
    assert.equal(j.hosted, true);
    assert.deepEqual(j.local_roots, []);
    assert.equal(j.github, false);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(res.headers['cache-control'], 'no-store');
    const parsed = validateCapabilitiesPayload(j);
    assert.equal(parsed.served, true);

    const port2 = await start({ gate: allowGate(), allowNonDurableGate: true });
    const j2 = JSON.parse((await call(port2, 'GET', '/api/capabilities', { Host: HOST })).body);
    assert.equal(j2.github, true);

    // A non-durable gate alone is not enough unless explicitly allowed.
    const port3 = await start({ gate: allowGate() });
    const j3 = JSON.parse((await call(port3, 'GET', '/api/capabilities', { Host: HOST })).body);
    assert.equal(j3.github, false);
  });

  it('rejects untrusted hosts, origins, fetch sites, media types and oversize bodies', async () => {
    const port = await start({ gate: allowGate(), allowNonDurableGate: true });
    const bad = await call(port, 'GET', '/api/capabilities', { Host: 'evil.example' });
    assert.equal(bad.status, 403);
    const noOrigin = await call(
      port,
      'POST',
      '/api/scan/github',
      { Host: HOST, 'Content-Type': 'application/json' },
      scanBody
    );
    assert.equal(noOrigin.status, 403);
    const wrongOrigin = await call(
      port,
      'POST',
      '/api/scan/github',
      { ...goodHeaders, Origin: 'https://evil.example' },
      scanBody
    );
    assert.equal(wrongOrigin.status, 403);
    const httpOrigin = await call(
      port,
      'POST',
      '/api/scan/github',
      { ...goodHeaders, Origin: `http://${HOST}` },
      scanBody
    );
    assert.equal(httpOrigin.status, 403);
    const cross = await call(
      port,
      'POST',
      '/api/scan/github',
      { ...goodHeaders, 'Sec-Fetch-Site': 'cross-site' },
      scanBody
    );
    assert.equal(cross.status, 403);
    const wrongType = await call(
      port,
      'POST',
      '/api/scan/github',
      { ...goodHeaders, 'Content-Type': 'text/plain' },
      scanBody
    );
    assert.equal(wrongType.status, 415);
    const big = await call(
      port,
      'POST',
      '/api/scan/github',
      goodHeaders,
      JSON.stringify({ url: 'https://github.com/a/b', pad: 'x'.repeat(HOSTED_LIMITS.maxBodyBytes) })
    );
    assert.equal(big.status, 413);
    const badUrl = await call(port, 'POST', '/api/scan/github', goodHeaders, '{"url":"http://example.com/x"}');
    assert.equal(badUrl.status >= 400 && badUrl.status < 500, true);
    const get = await call(port, 'GET', '/api/scan/github', { Host: HOST });
    assert.equal(get.status, 405);
    const local = await call(port, 'POST', '/api/scan/local', goodHeaders, '{}');
    assert.equal(local.status, 404);
    const cancel = await call(port, 'POST', '/api/scan/cancel', goodHeaders, '{}');
    assert.equal(cancel.status, 404);
  });

  it('answers 503 SCANNER_DISABLED when switched off or without a usable gate', async () => {
    const off = await start({ githubEnabled: false, gate: allowGate(), allowNonDurableGate: true });
    const r1 = await call(off, 'POST', '/api/scan/github', goodHeaders, scanBody);
    assert.equal(r1.status, 503);
    assert.equal(JSON.parse(r1.body).error.code, 'SCANNER_DISABLED');
    const noGate = await start({});
    const r2 = await call(noGate, 'POST', '/api/scan/github', goodHeaders, scanBody);
    assert.equal(r2.status, 503);
  });

  it('scans a public archive through the killable worker and returns a valid streamed envelope', async () => {
    const port = await start({
      gate: allowGate(),
      allowNonDurableGate: true,
      githubTransport: transportFor(await smallZip()),
    });
    const res = await call(port, 'POST', '/api/scan/github', goodHeaders, scanBody);
    assert.equal(res.status, 200, res.body.slice(0, 200));
    assert.equal(res.headers['content-length'], undefined);
    const env = JSON.parse(res.body) as { graph: unknown; notices: string[]; incomplete: boolean };
    assert.deepEqual(Object.keys(env).sort(), ['graph', 'incomplete', 'notices']);
    assert.equal(validateCodeGraph(env.graph).ok, true);
    assert.equal(res.body.includes('"/tmp'), false);
  });

  it('fails closed on a gate that is unreachable and rate limits repeat callers', async () => {
    const broken: RateGate = {
      durable: true,
      async check() {
        throw new Error('store down');
      },
    };
    const p1 = await start({ gate: broken, githubTransport: transportFor(await smallZip()) });
    const r1 = await call(p1, 'POST', '/api/scan/github', goodHeaders, scanBody);
    assert.equal(r1.status, 503);
    assert.equal(JSON.parse(r1.body).error.code, 'SCANNER_UNAVAILABLE');

    const p2 = await start({
      gate: createMemoryGate(1),
      allowNonDurableGate: true,
      githubTransport: transportFor(await smallZip()),
    });
    const hdr = { ...goodHeaders, 'x-real-ip': '203.0.113.9' };
    assert.equal((await call(p2, 'POST', '/api/scan/github', hdr, scanBody)).status, 200);
    const second = await call(p2, 'POST', '/api/scan/github', hdr, scanBody);
    assert.equal(second.status, 429);
    assert.ok(second.headers['retry-after']);
  });

  it('answers BUDGET_EXHAUSTED without a Retry-After promise when the total budget is spent', async () => {
    const spent: RateGate = {
      durable: true,
      async check() {
        return { ok: false, budgetExhausted: true };
      },
    };
    const p = await start({ gate: spent, githubTransport: transportFor(await smallZip()) });
    const r = await call(p, 'POST', '/api/scan/github', goodHeaders, scanBody);
    assert.equal(r.status, 429);
    assert.equal(JSON.parse(r.body).error.code, 'BUDGET_EXHAUSTED');
    assert.equal(r.headers['retry-after'], undefined);
  });

  it('saves one share per admitted successful scan and serves it read only', async () => {
    const stored = new Map<string, string>();
    let creates = 0;
    let reads = 0;
    const shares: ShareBackend = {
      async create(input) {
        creates += 1;
        const id = `share-${creates}-abcdefghij`;
        stored.set(id, input.graphJson);
        return { id, expiresAt: '2026-12-28T19:18:40.602Z' };
      },
      async get(id) {
        const payloadJson = stored.get(id);
        return payloadJson ? { payloadJson, repo: 'o/r', expiresAt: '2026-12-29T00:00:00.000Z' } : null;
      },
      async checkRead() {
        reads += 1;
        return reads > 2 ? { ok: false, retryAfterSeconds: 7 } : { ok: true };
      },
    };
    const p = await start({
      gate: allowGate(),
      allowNonDurableGate: true,
      shares,
      githubTransport: transportFor(await smallZip()),
    });
    const caps = JSON.parse((await call(p, 'GET', '/api/capabilities', goodHeaders)).body);
    assert.equal(caps.share, true);
    const scan = await call(p, 'POST', '/api/scan/github', goodHeaders, scanBody);
    assert.equal(scan.status, 200);
    assert.equal(creates, 1);
    const id = String(scan.headers['x-faultline-share']);
    assert.match(id, /^[A-Za-z0-9_-]{10,64}$/);
    assert.equal(scan.headers['x-faultline-share-expires'], '2026-12-28T19:18:40.602Z');
    const got = await call(p, 'GET', `/api/share/${id}`, goodHeaders);
    assert.equal(got.status, 200);
    assert.equal(got.body, scan.body);
    assert.equal(got.headers['x-faultline-share-repo'], 'o/r');
    assert.equal((await call(p, 'GET', '/api/share/not-there-abcdef', goodHeaders)).status, 404);
    assert.equal((await call(p, 'GET', '/api/share/bad', goodHeaders)).status, 404);
    assert.equal((await call(p, 'POST', `/api/share/${id}`, goodHeaders, '{}')).status, 405);
    const limited = await call(p, 'GET', `/api/share/${id}`, goodHeaders);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers['retry-after'], '7');
    assert.equal(creates, 1);
  });

  it('rejects requests with no attributable client address', async () => {
    const port = await start({ gate: allowGate(), allowNonDurableGate: true });
    const { 'x-real-ip': _drop, ...noIp } = goodHeaders;
    void _drop;
    const res = await call(port, 'POST', '/api/scan/github', noIp, scanBody);
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).error.code, 'CLIENT_UNIDENTIFIED');
  });

  it('enforces the cumulative inflated-bytes budget on actual output, not declared sizes', async () => {
    const zip = new JSZip();
    const body = 'a'.repeat(1_000_000);
    for (let i = 0; i < 60; i++) {
      zip.file(`b-HEAD/src/f${i}.ts`, `export const v${i} = "${body}";\n`);
    }
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const port = await start({
      gate: allowGate(),
      allowNonDurableGate: true,
      githubTransport: transportFor(buf),
    });
    const res = await call(port, 'POST', '/api/scan/github', goodHeaders, scanBody);
    assert.equal(res.status, 200);
    const env = JSON.parse(res.body) as { notices: string[]; incomplete: boolean };
    assert.equal(env.incomplete, true);
    assert.ok(env.notices.some((n) => n.includes('48 MiB cumulative inflate budget')), env.notices.join('|'));
  });

  it('refuses archives whose declared expansion is over the hosted cap before any scan', async () => {
    const zip = new JSZip();
    zip.file('big-HEAD/data.txt', Buffer.alloc(HOSTED_LIMITS.maxDeclaredUncompressedBytes + 1024 * 1024));
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    assert.ok(buf.length < HOSTED_LIMITS.maxArchiveBytes);
    const port = await start({
      gate: allowGate(),
      allowNonDurableGate: true,
      githubTransport: transportFor(buf),
    });
    const res = await call(port, 'POST', '/api/scan/github', goodHeaders, scanBody);
    assert.equal(res.status, 413);
    assert.equal(JSON.parse(res.body).error.code, 'ARCHIVE_TOO_LARGE');
  });

  it('terminates the worker at the wall timeout', async () => {
    const port = await start({
      gate: allowGate(),
      allowNonDurableGate: true,
      githubTransport: transportFor(await smallZip()),
      workerWallTimeoutMs: 1,
    });
    const res = await call(port, 'POST', '/api/scan/github', goodHeaders, scanBody);
    assert.equal(res.status, 504);
    assert.equal(JSON.parse(res.body).error.code, 'WORKER_TIMEOUT');
  });

  it('fails closed when the worker file is missing', async () => {
    const port = await start({
      gate: allowGate(),
      allowNonDurableGate: true,
      githubTransport: transportFor(await smallZip()),
      workerScriptPath: '/nonexistent/worker.js',
    });
    const res = await call(port, 'POST', '/api/scan/github', goodHeaders, scanBody);
    assert.equal(res.status >= 500, true);
    assert.notEqual(res.status, 200);
  });

  it('derives allowed hosts from trusted env values only and picks documented client headers', () => {
    assert.equal(normalizeHost('HTTPS://Foo.Vercel.app/path'), 'foo.vercel.app');
    const hosts = allowedHostsFromEnv({
      VERCEL_PROJECT_PRODUCTION_URL: 'a.vercel.app',
      VERCEL_URL: 'b-123.vercel.app',
      FAULTLINE_ALLOWED_HOSTS: 'c.example, d.example',
    } as NodeJS.ProcessEnv);
    assert.deepEqual(hosts.sort(), ['a.vercel.app', 'b-123.vercel.app', 'c.example', 'd.example']);
    const req = { headers: { 'x-forwarded-for': '1.1.1.1', 'x-real-ip': '2.2.2.2' } } as unknown as http.IncomingMessage;
    assert.equal(clientAddress(req), '2.2.2.2');
  });

  it('validates the hosted capabilities flag strictly on the client', () => {
    const base = { served: true, local_roots: [], github: true, limits: {}, version: '1' };
    assert.equal(validateCapabilitiesPayload({ ...base, hosted: true }).served, true);
    assert.equal(validateCapabilitiesPayload({ ...base, hosted: 'yes' }).served, false);
    assert.equal(
      validateCapabilitiesPayload({ ...base, hosted: true, local_roots: [{ id: 'r0', label: 'x' }] }).served,
      false
    );
    const local = validateCapabilitiesPayload({ ...base, local_roots: [{ id: 'r0', label: 'x' }] });
    assert.equal(local.served, true);
    assert.equal('hosted' in local, false);
  });
});
