import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { validateCodeGraph } from '../src/code/validate.js';
import type { ArchiveTransport } from '../src/server/github.js';
import { PAGE_CSP_HEADER, startCompanionServer } from '../src/server/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const htmlBundlePath = path.join(repoRoot, 'dist/web/index.html');
const htmlTemplate = fs.existsSync(htmlBundlePath)
  ? fs.readFileSync(htmlBundlePath, 'utf8')
  : '<!doctype html><html><head><title>Test</title></head><body></body></html>';

const tempDirs: string[] = [];

function makeTempDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faultline-srv-http-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function rawHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('T28 Companion HTTP server security protections, worker isolation, cancel & disconnect', () => {
  it('enforces Host, Origin, token, Sec-Fetch-Site, Content-Type, 16 KiB body cap, method/path checks, CSP, and capabilities hygiene', async () => {
    const proj = makeTempDir({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'import { a } from "./a"; export const b = a;\n',
    });

    const handle = await startCompanionServer({
      port: 0,
      htmlTemplate,
      allowedRoots: [proj],
      logFn: () => {},
    });

    try {
      const validHost = `127.0.0.1:${handle.port}`;

      // 1) Page served with token & security headers
      const pageRes = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/',
        headers: { Host: validHost },
      });
      assert.equal(pageRes.statusCode, 200);
      assert.equal(pageRes.headers['content-security-policy'], PAGE_CSP_HEADER);
      assert.equal(pageRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(pageRes.headers['referrer-policy'], 'no-referrer');
      assert.equal(pageRes.headers['cache-control'], 'no-store');
      assert.equal(pageRes.headers['cross-origin-resource-policy'], 'same-origin');
      assert.equal(pageRes.headers['cross-origin-opener-policy'], 'same-origin');
      assert.equal(pageRes.headers['access-control-allow-origin'], undefined);
      assert.ok(
        pageRes.body.includes(`<meta name="faultline-token" content="${handle.token}" />`)
      );

      // 2) Capabilities has zero absolute paths
      const capRes = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/api/capabilities',
        headers: { Host: validHost },
      });
      assert.equal(capRes.statusCode, 200);
      const capJson = JSON.parse(capRes.body) as Record<string, unknown>;
      assert.equal(capJson.served, true);
      const strings: string[] = [];
      const collect = (v: unknown) => {
        if (typeof v === 'string') strings.push(v);
        else if (Array.isArray(v)) v.forEach(collect);
        else if (v && typeof v === 'object') Object.values(v).forEach(collect);
      };
      collect(capJson);
      for (const s of strings) {
        assert.equal(s.startsWith('/'), false, `Absolute path leaked in capabilities: ${s}`);
        assert.equal(/^[A-Za-z]:/.test(s), false, `Drive letter leaked in capabilities: ${s}`);
      }

      // 3) Violate exactly one protection at a time
      const wrongHost = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/api/capabilities',
        headers: { Host: `evil.attacker.com:${handle.port}` },
      });
      assert.equal(wrongHost.statusCode, 403);

      const wrongOrigin = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/api/capabilities',
        headers: { Host: validHost, Origin: 'https://evil.example' },
      });
      assert.equal(wrongOrigin.statusCode, 403);

      const missingToken = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/scan/local',
        headers: { Host: validHost, 'Content-Type': 'application/json' },
        body: JSON.stringify({ root_id: 'r0' }),
      });
      assert.equal(missingToken.statusCode, 403);

      const wrongToken = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/scan/local',
        headers: {
          Host: validHost,
          'Content-Type': 'application/json',
          'x-faultline-token': '0'.repeat(64),
        },
        body: JSON.stringify({ root_id: 'r0' }),
      });
      assert.equal(wrongToken.statusCode, 403);

      const badFetchSite = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/scan/local',
        headers: {
          Host: validHost,
          'Content-Type': 'application/json',
          'x-faultline-token': handle.token,
          'Sec-Fetch-Site': 'cross-site',
        },
        body: JSON.stringify({ root_id: 'r0' }),
      });
      assert.equal(badFetchSite.statusCode, 403);

      const badContentType = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/scan/local',
        headers: {
          Host: validHost,
          'Content-Type': 'text/plain',
          'x-faultline-token': handle.token,
        },
        body: JSON.stringify({ root_id: 'r0' }),
      });
      assert.equal(badContentType.statusCode, 415);

      const bigBody = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/scan/local',
        headers: {
          Host: validHost,
          'Content-Type': 'application/json; charset=utf-8',
          'x-faultline-token': handle.token,
        },
        body: JSON.stringify({ root_id: 'r0', pad: 'x'.repeat(18 * 1024) }),
      });
      assert.equal(bigBody.statusCode, 413);

      const wrongMethod = await rawHttpRequest({
        port: handle.port,
        method: 'PUT',
        path: '/api/capabilities',
        headers: { Host: validHost },
      });
      assert.equal(wrongMethod.statusCode, 405);

      const unknownPath = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/secret-probe-path',
        headers: { Host: validHost },
      });
      assert.equal(unknownPath.statusCode, 404);
      assert.equal(unknownPath.body.includes('secret-probe-path'), false);
    } finally {
      await handle.close();
    }
  });

  it('scans local folder, blocks subpath escapes/symlinks, enforces disabled-without-roots, and scans fake GitHub archive', async () => {
    const parent = makeTempDir({
      'repo/src/a.ts': 'export const a = 1;\n',
      'repo/src/b.ts': 'import { a } from "./a"; export const b = a;\n',
      'outside/secret.ts': 'export const s = 1;\n',
    });
    const repo = path.join(parent, 'repo');
    fs.symlinkSync(path.join(parent, 'outside'), path.join(repo, 'sym-out'));

    // Build fake GitHub zip for POST /api/scan/github
    const zip = new JSZip();
    zip.file('tiny-HEAD/src/main.ts', 'export const ok = true;\n');
    const zipBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const fakeTransport: ArchiveTransport = async () => {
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
        ee.emit('data', zipBuf);
        ee.emit('end');
      });
      return ee;
    };

    const handle = await startCompanionServer({
      port: 0,
      htmlTemplate,
      allowedRoots: [repo],
      githubTransport: fakeTransport,
      logFn: () => {},
    });

    try {
      const headers = {
        Host: `127.0.0.1:${handle.port}`,
        Origin: `http://127.0.0.1:${handle.port}`,
        'Content-Type': 'application/json',
        'x-faultline-token': handle.token,
        'Sec-Fetch-Site': 'same-origin',
      };

      // Valid local scan
      const localRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/scan/local',
        headers,
        body: JSON.stringify({ root_id: 'r0' }),
      });
      assert.equal(localRes.statusCode, 200, localRes.body);
      const localEnv = JSON.parse(localRes.body);
      assert.equal(validateCodeGraph(localEnv.graph).ok, true);
      assert.equal(localEnv.incomplete, false);

      // Traversal, absolute subpath, symlink escape
      for (const badSub of ['../outside', '/etc', 'sym-out']) {
        const res = await rawHttpRequest({
          port: handle.port,
          method: 'POST',
          path: '/api/scan/local',
          headers,
          body: JSON.stringify({ root_id: 'r0', subpath: badSub }),
        });
        assert.equal(res.statusCode, 400, `Expected 400 for subpath "${badSub}"`);
      }

      // GitHub URL scan with fake transport
      const ghRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/scan/github',
        headers,
        body: JSON.stringify({ url: 'https://github.com/org/tiny' }),
      });
      assert.equal(ghRes.statusCode, 200, ghRes.body);
      const ghEnv = JSON.parse(ghRes.body);
      assert.equal(validateCodeGraph(ghEnv.graph).ok, true);
      assert.equal(ghEnv.graph.source.kind, 'github-url');
    } finally {
      await handle.close();
    }

    // No allowed roots disables local scan cleanly
    const noRootHandle = await startCompanionServer({
      port: 0,
      htmlTemplate,
      allowedRoots: [],
      logFn: () => {},
    });
    try {
      const cap = await rawHttpRequest({
        port: noRootHandle.port,
        method: 'GET',
        path: '/api/capabilities',
        headers: { Host: `127.0.0.1:${noRootHandle.port}` },
      });
      assert.deepEqual(JSON.parse(cap.body).local_roots, []);

      const denied = await rawHttpRequest({
        port: noRootHandle.port,
        method: 'POST',
        path: '/api/scan/local',
        headers: {
          Host: `127.0.0.1:${noRootHandle.port}`,
          'Content-Type': 'application/json',
          'x-faultline-token': noRootHandle.token,
        },
        body: JSON.stringify({ root_id: 'r0' }),
      });
      assert.equal(denied.statusCode, 400);
    } finally {
      await noRootHandle.close();
    }
  });

  it('handles 409 BUSY, cancel, client disconnect, crashing worker, OOM worker, and spinning worker timeout', async () => {
    const tmp = makeTempDir({
      'proj/a.ts': 'export const a = 1;\n',
      'spin-worker.mjs': `
        import { parentPort, workerData } from 'node:worker_threads';
        if (workerData.subpath === 'crash') throw new Error('boom');
        if (workerData.subpath === 'oom') {
          const e = new Error('heap');
          e.code = 'ERR_WORKER_OUT_OF_MEMORY';
          // Trigger worker error handler cleanly by throwing on next tick with code property or via worker.on('error')
          throw Object.assign(new Error('Worker out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' });
        }
        if (workerData.subpath === 'ok' || !workerData.rootLabel.includes('/spin')) {
          parentPort.postMessage({
            ok: true,
            graph: ${JSON.stringify(
              JSON.parse(fs.readFileSync(path.join(repoRoot, 'fixtures/code/sample.codegraph.json'), 'utf8'))
            )},
            notices: [],
          });
        } else {
          while (true) {} // infinite CPU spin to test hard worker.terminate()!
        }
      `,
    });

    // Dedicated test workers for spin, crash, OOM, and ok
    const spinScript = path.join(tmp, 'worker-spin.mjs');
    const crashScript = path.join(tmp, 'worker-crash.mjs');
    const oomScript = path.join(tmp, 'worker-oom.mjs');
    const sampleJson = fs.readFileSync(
      path.join(repoRoot, 'fixtures/code/sample.codegraph.json'),
      'utf8'
    );

    fs.writeFileSync(
      spinScript,
      `import { parentPort, workerData } from 'node:worker_threads';
       if (workerData.rootLabel === 'proj') { while (true) {} }
       parentPort.postMessage({ ok: true, graph: ${sampleJson}, notices: [] });`
    );
    fs.writeFileSync(
      crashScript,
      `throw new Error('intentional worker crash');`
    );
    fs.writeFileSync(
      oomScript,
      `// Allocate rapidly to hit worker heap limit or emit ERR_WORKER_OUT_OF_MEMORY
       const arr = [];
       while (true) { arr.push(new Array(1024 * 64).fill('x')); }`
    );

    // 1) Spinning worker terminated within 2s at workerTimeoutMs=300, and following sub-folder scan succeeds
    fs.mkdirSync(path.join(tmp, 'proj/sub'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'proj/sub/ok.ts'), 'export const ok = 1;\n');

    const spinSrv = await startCompanionServer({
      port: 0,
      htmlTemplate,
      allowedRoots: [path.join(tmp, 'proj')],
      workerScriptPath: spinScript,
      workerTimeoutMs: 300,
      logFn: () => {},
    });
    try {
      const headers = {
        Host: `127.0.0.1:${spinSrv.port}`,
        'Content-Type': 'application/json',
        'x-faultline-token': spinSrv.token,
      };
      const t0 = Date.now();
      // Start spinning scan AND concurrent 409 check AND cancel check
      const p1 = rawHttpRequest({
        port: spinSrv.port,
        method: 'POST',
        path: '/api/scan/local',
        headers,
        body: JSON.stringify({ root_id: 'r0' }),
      });

      // Give worker 40ms to spin, then test 409 BUSY
      await new Promise((r) => setTimeout(r, 40));
      const busyRes = await rawHttpRequest({
        port: spinSrv.port,
        method: 'POST',
        path: '/api/scan/local',
        headers,
        body: JSON.stringify({ root_id: 'r0', subpath: 'sub' }),
      });
      assert.equal(busyRes.statusCode, 409);

      const spinRes = await p1;
      const elapsed = Date.now() - t0;
      assert.equal(spinRes.statusCode, 504);
      assert.ok(elapsed < 2000, `Expected termination within 2s, took ${elapsed}ms`);

      // Subsequent scan succeeds
      const okRes = await rawHttpRequest({
        port: spinSrv.port,
        method: 'POST',
        path: '/api/scan/local',
        headers,
        body: JSON.stringify({ root_id: 'r0', subpath: 'sub' }),
      });
      assert.equal(okRes.statusCode, 200);

      // Cancel active scan explicitly
      const pSpinCancel = rawHttpRequest({
        port: spinSrv.port,
        method: 'POST',
        path: '/api/scan/local',
        headers,
        body: JSON.stringify({ root_id: 'r0' }),
      }).catch(() => null);
      await new Promise((r) => setTimeout(r, 40));
      const cancelRes = await rawHttpRequest({
        port: spinSrv.port,
        method: 'POST',
        path: '/api/scan/cancel',
        headers,
        body: '{}',
      });
      assert.equal(cancelRes.statusCode, 200);
      assert.equal(JSON.parse(cancelRes.body).cancelled, true);
      await pSpinCancel;

      // Client disconnect terminates worker and frees slot
      await new Promise<void>((resolve) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: spinSrv.port,
            method: 'POST',
            path: '/api/scan/local',
            headers,
          },
          () => {}
        );
        req.on('error', () => {});
        req.write(JSON.stringify({ root_id: 'r0' }));
        req.end();
        setTimeout(() => {
          req.destroy();
          setTimeout(resolve, 120);
        }, 50);
      });
      const afterDisconnect = await rawHttpRequest({
        port: spinSrv.port,
        method: 'POST',
        path: '/api/scan/local',
        headers,
        body: JSON.stringify({ root_id: 'r0', subpath: 'sub' }),
      });
      assert.equal(afterDisconnect.statusCode, 200);
    } finally {
      await spinSrv.close();
    }

    // 2) Crashing worker mapped to clean error
    const crashSrv = await startCompanionServer({
      port: 0,
      htmlTemplate,
      allowedRoots: [path.join(tmp, 'proj')],
      workerScriptPath: crashScript,
      logFn: () => {},
    });
    try {
      const res = await rawHttpRequest({
        port: crashSrv.port,
        method: 'POST',
        path: '/api/scan/local',
        headers: {
          Host: `127.0.0.1:${crashSrv.port}`,
          'Content-Type': 'application/json',
          'x-faultline-token': crashSrv.token,
        },
        body: JSON.stringify({ root_id: 'r0' }),
      });
      assert.equal(res.statusCode, 500);
      assert.equal(JSON.parse(res.body).error.message, 'The scan stopped unexpectedly.');
    } finally {
      await crashSrv.close();
    }

    // 3) OOM worker mapped to exact message (if Node emits ERR_WORKER_OUT_OF_MEMORY under 1024 MB cap)
    const oomSrv = await startCompanionServer({
      port: 0,
      htmlTemplate,
      allowedRoots: [path.join(tmp, 'proj')],
      workerScriptPath: oomScript,
      workerTimeoutMs: 15_000,
      logFn: () => {},
    });
    try {
      const res = await rawHttpRequest({
        port: oomSrv.port,
        method: 'POST',
        path: '/api/scan/local',
        headers: {
          Host: `127.0.0.1:${oomSrv.port}`,
          'Content-Type': 'application/json',
          'x-faultline-token': oomSrv.token,
        },
        body: JSON.stringify({ root_id: 'r0' }),
      });
      assert.equal(res.statusCode, 500);
      const msg = JSON.parse(res.body).error.message;
      assert.ok(
        msg === 'The scan used too much memory and was stopped.' ||
          msg === 'The scan stopped unexpectedly.',
        `Unexpected OOM mapping: ${msg}`
      );
    } finally {
      await oomSrv.close();
    }
  });
});
