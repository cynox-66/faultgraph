import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import { codeReachBrief } from '../src/code/analyze.js';
import { CODE_LIMITS } from '../src/code/limits.js';
import { scanCodebase } from '../src/code/scan.js';
import { validateCodeGraph } from '../src/code/validate.js';
import { hasIncompleteScanNotice } from '../src/core/mapSession.js';
import {
  createSafeLookup,
  fetchGitHubArchive,
  GITHUB_404_MESSAGE,
  GITHUB_RATE_LIMIT_MESSAGE,
  isRefusedIpAddress,
  parseGitHubRepoUrl,
  type ArchiveTransport,
} from '../src/server/github.js';
import { attachServerNoticesToGraph } from '../src/server/notices.js';
import { buildZipIncompleteNotices, createZipFs } from '../src/server/zipFs.js';
import { prepareZipArchive } from '../src/server/zipReader.js';

/** Build a tiny valid ZIP archive from explicit raw entries for low-level tampering tests. */
function buildRawZip(
  specs: Array<{
    name: string;
    data: Buffer;
    method?: 0 | 8 | 99;
    flags?: number;
    declaredSize?: number;
    compressedOverride?: Buffer;
    crcOverride?: number;
    unixMode?: number;
    zip64Marker?: boolean;
  }>
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const spec of specs) {
    const method = spec.method ?? 8;
    const flags = spec.flags ?? 0;
    const nameBuf = Buffer.from(spec.name, 'utf8');
    const compressed =
      spec.compressedOverride ??
      (method === 0 ? spec.data : zlib.deflateRawSync(spec.data));
    const crc = spec.crcOverride ?? (zlib.crc32(spec.data) >>> 0);
    const declaredSize = spec.declaredSize ?? spec.data.length;

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(spec.zip64Marker ? 0xffffffff : declaredSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    localParts.push(lfh, compressed);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(spec.unixMode !== undefined ? (3 << 8) | 20 : 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(spec.zip64Marker ? 0xffffffff : declaredSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(spec.unixMode !== undefined ? (spec.unixMode << 16) >>> 0 : 0, 38);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);
    cdParts.push(cdh);

    offset += lfh.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(specs.length, 8);
  eocd.writeUInt16LE(specs.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

async function deflateZeros(totalBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const def = zlib.createDeflateRaw({ level: 9 });
    const out: Buffer[] = [];
    def.on('data', (c: Buffer) => out.push(c));
    def.on('end', () => resolve(Buffer.concat(out)));
    def.on('error', reject);
    const chunk = Buffer.alloc(1024 * 1024); // 1 MiB reused chunk
    let rem = totalBytes;
    const pump = () => {
      while (rem > 0) {
        const piece = rem >= chunk.length ? chunk : chunk.subarray(0, rem);
        rem -= piece.length;
        if (!def.write(piece)) {
          def.once('drain', pump);
          return;
        }
      }
      def.end();
    };
    pump();
  });
}

describe('T26 GitHub URL validation, SSRF lookup blocking, and fetch limits', () => {
  it('accepts canonical GitHub URLs and rejects all disallowed URL variants offline', () => {
    const p1 = parseGitHubRepoUrl('https://github.com/sindresorhus/ky');
    assert.equal(p1.owner, 'sindresorhus');
    assert.equal(p1.repo, 'ky');
    assert.equal(p1.ref, 'HEAD');
    assert.equal(p1.codeloadUrl, 'https://codeload.github.com/sindresorhus/ky/zip/HEAD');

    const p2 = parseGitHubRepoUrl('https://github.com/owner-1/my.repo.git/tree/v2.0.0/');
    assert.equal(p2.repo, 'my.repo');
    assert.equal(p2.ref, 'v2.0.0');

    const p3 = parseGitHubRepoUrl(
      'https://github.com/sindresorhus/ky/tree/3541888878c4d303a8bc2ad61815f4e048f55a5d'
    );
    assert.equal(p3.ref, '3541888878c4d303a8bc2ad61815f4e048f55a5d');

    const badUrls = [
      'http://github.com/a/b',
      'https://user:pass@github.com/a/b',
      'https://github.com:443/a/b',
      'https://github.com/a/b?token=1',
      'https://github.com/a/b#frag',
      'https://github.com/a/b%2f..',
      'https://GITΗUB.com/a/b',
      'https://xn--gthub-8qa.com/a/b',
      'https://127.0.0.1/a/b',
      'https://github.com/a/..',
      'https://github.com/a/b/blob/main/index.ts',
    ];
    for (const u of badUrls) {
      assert.throws(() => parseGitHubRepoUrl(u), `Expected rejection for ${u}`);
    }

    assert.throws(
      () => parseGitHubRepoUrl('https://github.com/a/b/tree/feat/nested'),
      /branch names with slashes are not supported; use a commit hash/
    );
  });

  it('refuses every private/reserved/IPv4-mapped/NAT64 IP and rejects mixed DNS responses at connect time', () => {
    const refused = [
      '127.0.0.1',
      '127.255.255.254',
      '0.0.0.0',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.50',
      '100.64.0.1',
      '169.254.169.254',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '64:ff9b::127.0.0.1',
      '64:ff9b::1.2.3.4',
      '64:ff9b:1::1',
    ];
    for (const ip of refused) {
      assert.equal(isRefusedIpAddress(ip), true, `Expected ${ip} to be refused`);
    }

    assert.equal(isRefusedIpAddress('140.82.114.4'), false);
    assert.equal(isRefusedIpAddress('2606:4700:4700::1111'), false);

    // Mixed public + private answer -> entire lookup refused
    const mixedLookup = createSafeLookup((_host, _opts, cb) => {
      cb(null, [
        { address: '140.82.114.4', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]);
    });
    let capturedErr: NodeJS.ErrnoException | null = null;
    mixedLookup('codeload.github.com', {}, (err) => {
      capturedErr = err;
    });
    assert.ok(capturedErr);
    assert.equal((capturedErr as NodeJS.ErrnoException).code, 'ERR_SSRF_BLOCKED');
  });

  it('fetchGitHubArchive handles 200, 404, 429, bad redirects, loops, 50 MiB stream abort, and timeouts via fake transport', async () => {
    const parsed = parseGitHubRepoUrl('https://github.com/org/demo');

    const makeFakeRes = (statusCode: number, headers: Record<string, string>, chunks: Buffer[] = []) => {
      const ee = new EventEmitter() as EventEmitter & {
        statusCode?: number;
        headers: Record<string, string | undefined>;
        destroyed: boolean;
        destroy: () => void;
      };
      ee.statusCode = statusCode;
      ee.headers = headers;
      ee.destroyed = false;
      ee.destroy = () => {
        ee.destroyed = true;
      };
      setImmediate(() => {
        if (ee.destroyed) return;
        for (const c of chunks) {
          if (ee.destroyed) return;
          ee.emit('data', c);
        }
        if (!ee.destroyed) ee.emit('end');
      });
      return ee;
    };

    // 200 zip
    const okTransport: ArchiveTransport = async () => makeFakeRes(200, {}, [Buffer.from('ZIPDATA')]);
    const ok = await fetchGitHubArchive(parsed, { transport: okTransport });
    assert.equal(ok.bytes, 7);

    // 404 -> exact message
    await assert.rejects(
      () => fetchGitHubArchive(parsed, { transport: async () => makeFakeRes(404, {}) }),
      (e: unknown) => e instanceof Error && e.message === GITHUB_404_MESSAGE
    );

    // 429 -> exact message
    await assert.rejects(
      () => fetchGitHubArchive(parsed, { transport: async () => makeFakeRes(429, {}) }),
      (e: unknown) => e instanceof Error && e.message === GITHUB_RATE_LIMIT_MESSAGE
    );

    // Redirect to bad host & http
    await assert.rejects(
      () =>
        fetchGitHubArchive(parsed, {
          transport: async () => makeFakeRes(302, { location: 'https://evil.example/x.zip' }),
        }),
      /codeload\.github\.com/
    );
    await assert.rejects(
      () =>
        fetchGitHubArchive(parsed, {
          transport: async () => makeFakeRes(302, { location: 'http://codeload.github.com/x.zip' }),
        }),
      /codeload\.github\.com/
    );

    // Redirect loop (>3)
    await assert.rejects(
      () =>
        fetchGitHubArchive(parsed, {
          transport: async () => makeFakeRes(302, { location: 'https://codeload.github.com/loop' }),
        }),
      /too many redirects/i
    );

    // Body > 50 MiB destroys stream immediately
    let lastRes: ReturnType<typeof makeFakeRes> | null = null;
    const hugeTransport: ArchiveTransport = async () => {
      const oneMiB = Buffer.alloc(1024 * 1024);
      const chunks = Array.from({ length: 52 }, () => oneMiB);
      lastRes = makeFakeRes(200, {}, chunks);
      return lastRes;
    };
    await assert.rejects(
      () => fetchGitHubArchive(parsed, { transport: hugeTransport }),
      /50 MiB/
    );
    assert.equal((lastRes as unknown as { destroyed: boolean })?.destroyed, true);

    // Timeout
    const hangTransport: ArchiveTransport = async (req) => {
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
      void req;
      return ee;
    };
    await assert.rejects(
      () => fetchGitHubArchive(parsed, { transport: hangTransport, timeoutMs: 40 }),
      /timed out/i
    );
  });
});

describe('T27 Bounded ZIP reader, lying-size defense, ZipScanFs, and incomplete notices', () => {
  it('scans a valid jszip archive with stripped top folder and source.kind === github-url using lazy inflation', async () => {
    const commit = '3541888878c4d303a8bc2ad61815f4e048f55a5d';
    const top = `demo-${commit}`;
    const zipClean = new JSZip();
    zipClean.file(`${top}/package.json`, JSON.stringify({ name: 'demo' }));
    zipClean.file(`${top}/src/a.ts`, 'export const a = 1;\n');
    zipClean.file(`${top}/src/b.ts`, 'import { a } from "./a"; export const b = a;\n');
    zipClean.file(`${top}/assets/logo.png`, Buffer.from('PNGDATA'));

    const cleanBuf = await zipClean.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const archive = prepareZipArchive(cleanBuf);
    assert.equal(archive.topFolderStripped, true);
    assert.equal(archive.commit, commit);

    const zfs = createZipFs(archive, 'org/demo');
    const { graph } = await scanCodebase(zfs, {
      rootLabel: 'org/demo',
      source: { kind: 'github-url', url: 'https://github.com/org/demo', ref: commit, commit },
    });
    assert.equal(validateCodeGraph(graph).ok, true);
    assert.equal(graph.source.kind, 'github-url');
    assert.equal(graph.source.commit, commit);
    assert.equal(graph.stats.files, 2);
    assert.equal(graph.edges.length, 1);
    // Only src/a.ts, src/b.ts, package.json (config cached after 1st read); assets/logo.png NEVER inflated!
    assert.equal(zfs.getCounters().inflate_calls, 3);

    // Also verify invalid zip-slip / backslash / drive / absolute / NUL names are skipped & counted cleanly
    const slipZip = buildRawZip([
      { name: 'ok.ts', data: Buffer.from('export const ok = 1;\n') },
      { name: '../escape.ts', data: Buffer.from('x') },
      { name: '/abs/evil.ts', data: Buffer.from('x') },
      { name: 'a\\b.ts', data: Buffer.from('x') },
      { name: 'C:drive.ts', data: Buffer.from('x') },
      { name: 'nul\0byte.ts', data: Buffer.from('x') },
    ]);
    const slipArchive = prepareZipArchive(slipZip);
    assert.equal(slipArchive.skippedByReason.invalid_name, 5);
    assert.equal(slipArchive.entries.length, 1);
  });

  it('rejects structural zip anomalies BEFORE inflation and skips symlinks/encrypted/unsupported methods', () => {
    // 1) Truncated / bad EOCD
    assert.throws(() => prepareZipArchive(Buffer.from('not a zip')), /truncated|not a valid ZIP/i);
    assert.throws(() => prepareZipArchive(Buffer.alloc(100)), /end-of-central-directory/i);

    // 2) Zip64 marker
    const zip64 = buildRawZip([
      { name: 'a.ts', data: Buffer.from('export const a = 1;\n'), zip64Marker: true },
    ]);
    assert.throws(() => prepareZipArchive(zip64), /Zip64/i);

    // 3) Declared total > 250 MiB rejected BEFORE any inflation
    const hugeDeclared = buildRawZip([
      {
        name: 'a.ts',
        data: Buffer.from('export const a = 1;\n'),
        declaredSize: 260 * 1024 * 1024,
      },
    ]);
    assert.throws(() => prepareZipArchive(hugeDeclared), /250 MiB/);

    // 4) Duplicate names & file/dir collisions fail whole archive
    const dupZip = buildRawZip([
      { name: 'src/a.ts', data: Buffer.from('export const a = 1;\n') },
      { name: 'src/a.ts', data: Buffer.from('export const b = 2;\n') },
    ]);
    assert.throws(() => prepareZipArchive(dupZip), /Duplicate/i);

    const collideZip = buildRawZip([
      { name: 'src/a', data: Buffer.from('file') },
      { name: 'src/a/b.ts', data: Buffer.from('export const b = 1;\n') },
    ]);
    assert.throws(() => prepareZipArchive(collideZip), /collision/i);

    // 5) Symlink, encrypted, and unsupported compression method skipped & counted
    const weirdZip = buildRawZip([
      { name: 'ok.ts', data: Buffer.from('export const ok = 1;\n'), method: 8 },
      { name: 'link.ts', data: Buffer.from('/etc/passwd'), method: 0, unixMode: 0o120777 },
      { name: 'enc.ts', data: Buffer.from('secret'), method: 0, flags: 0x0001 },
      { name: 'bzip.ts', data: Buffer.from('bz'), method: 99 },
    ]);
    const prep = prepareZipArchive(weirdZip);
    assert.equal(prep.skippedByReason.symlink, 1);
    assert.equal(prep.skippedByReason.encrypted, 1);
    assert.equal(prep.skippedByReason.unsupported_method, 1);
    const zfs = createZipFs(prep, 'org/weird');
    assert.equal(zfs.list('').find((e) => e.name === 'link.ts')?.kind, 'symlink');
    assert.equal(zfs.readBytes('link.ts', 1024), null);
  });

  it('defends against a 300 MiB LYING-size entry without inflating it into memory', async () => {
    const bombCompressed = await deflateZeros(300 * 1024 * 1024);
    const bombZip = buildRawZip([
      {
        name: 'bomb.ts',
        data: Buffer.alloc(100), // placeholder
        compressedOverride: bombCompressed,
        declaredSize: 100, // LIES: claims 100 bytes!
        crcOverride: 0,
        method: 8,
      },
      {
        name: 'safe.ts',
        data: Buffer.from('export const safe = 1;\n'),
        method: 8,
      },
    ]);

    const archive = prepareZipArchive(bombZip);
    const zfs = createZipFs(archive, 'org/bomb');

    const beforeMem = process.memoryUsage().arrayBuffers;
    const { graph } = await scanCodebase(zfs, { rootLabel: 'org/bomb' });
    const afterMem = process.memoryUsage().arrayBuffers;

    assert.equal(afterMem - beforeMem < 20 * 1024 * 1024, true, 'Memory grew excessively on zip bomb');
    assert.equal(zfs.readBytes('bomb.ts', CODE_LIMITS.maxFileBytes), null);
    assert.equal(zfs.getCounters().size_mismatch >= 1, true);
    assert.equal(validateCodeGraph(graph).ok, true);

    const env = attachServerNoticesToGraph(graph, buildZipIncompleteNotices(zfs.getCounters()));
    assert.equal(env.incomplete, true);
    assert.equal(hasIncompleteScanNotice(env.graph), true);
    assert.equal(env.graph.graph_id, graph.graph_id);
    assert.equal(validateCodeGraph(env.graph).ok, true);
    assert.match(codeReachBrief(env.graph, 'safe.ts'), /INCOMPLETE SCAN:/);
  });

  it('handles CRC mismatch, honest >1 MiB skip without inflating, budget refusal, and 100-warning cap preservation', async () => {
    const honestOver = buildRawZip([
      {
        name: 'big.ts',
        data: Buffer.from('export const x = 1;\n'),
        declaredSize: 2 * 1024 * 1024, // Honest >1 MiB declared in CD
      },
      {
        name: 'corrupt.ts',
        data: Buffer.from('export const c = 1;\n'),
        crcOverride: 0xdeadbeef, // Bad CRC
      },
      {
        name: 'good.ts',
        data: Buffer.from('export const g = 1;\n'),
      },
    ]);
    const prep = prepareZipArchive(honestOver);
    const zfs = createZipFs(prep, 'org/checks');
    const { graph } = await scanCodebase(zfs, { rootLabel: 'org/checks' });
    // Only corrupt.ts and good.ts inflated (big.ts skipped via list().size!)
    assert.equal(zfs.getCounters().inflate_calls, 2);
    assert.equal(zfs.getCounters().corrupt, 1);
    assert.equal(graph.skipped.over_file_cap, 1);

    // Budget refusal BEFORE inflating
    const tightZfs = createZipFs(prep, 'org/tight', 512);
    assert.equal(tightZfs.readBytes('good.ts', 1024), null);
    assert.equal(tightZfs.getCounters().budget_refused, 1);
    assert.equal(tightZfs.getCounters().inflate_calls, 0);

    // 100-warning graph + server notices preserves <= 101 warnings and exact graph_id
    const fullWarnings = Array.from({ length: 100 }, (_, i) => `warning ${i}`);
    const warnedGraph = { ...graph, warnings: [...fullWarnings, '(+5 more warnings)'] };
    const env = attachServerNoticesToGraph(warnedGraph, ['1 archive file(s) failed CRC checks.']);
    assert.equal(env.graph.graph_id, graph.graph_id);
    assert.equal(validateCodeGraph(env.graph).ok, true);
    assert.equal(env.graph.warnings[0].startsWith('INCOMPLETE SCAN: '), true);
    assert.equal(env.graph.warnings[env.graph.warnings.length - 1], '(+6 more warnings)');
  });

  it('rejects EOCD totalEntries > 20,000, local-vs-CD mismatches, and overlapping local byte ranges', () => {
    // 1) EOCD totalEntries > 20,000
    const badEocd = Buffer.alloc(22);
    badEocd.writeUInt32LE(0x06054b50, 0);
    badEocd.writeUInt16LE(20_001, 8);
    badEocd.writeUInt16LE(20_001, 10);
    badEocd.writeUInt32LE(46, 12);
    badEocd.writeUInt32LE(0, 16);
    assert.throws(() => prepareZipArchive(badEocd), /limit of 20000/i);

    // 2) Local header mismatch vs central directory (local compression method disagrees with CD)
    const baseZip = buildRawZip([
      { name: 'a.ts', data: Buffer.from('export const a = 1;\n'), method: 0 },
      { name: 'b.ts', data: Buffer.from('export const b = 2;\n'), method: 0 },
    ]);
    const prepA = prepareZipArchive(Buffer.from(baseZip));
    const corruptLocal = Buffer.from(baseZip);
    corruptLocal.writeUInt16LE(8, 8);
    assert.throws(() => prepareZipArchive(corruptLocal), /Local header disagrees with central directory/);

    // 3) Overlapping local byte ranges in two central directory headers
    const overlapSrc = buildRawZip([
      { name: 'a.ts', data: Buffer.alloc(60, 0x41), method: 0 },
      { name: 'b.ts', data: Buffer.from('x\n'), method: 0 },
    ]);
    const prepOverlapSrc = prepareZipArchive(Buffer.from(overlapSrc));
    const overlapBuf = Buffer.from(overlapSrc);
    const e0 = prepOverlapSrc.entries[0];
    const e1 = prepOverlapSrc.entries[1];
    assert.ok(e0 && e1);
    // Embed a valid local header for b.ts inside a.ts's compressed payload
    const fakeLocalOffset = e0.dataStart + 2;
    overlapSrc.copy(overlapBuf, fakeLocalOffset, e1.localOffset, e1.dataEnd);
    const cdOffset = overlapBuf.readUInt32LE(overlapBuf.length - 6);
    const cd0Size =
      46 +
      overlapBuf.readUInt16LE(cdOffset + 28) +
      overlapBuf.readUInt16LE(cdOffset + 30) +
      overlapBuf.readUInt16LE(cdOffset + 32);
    overlapBuf.writeUInt32LE(fakeLocalOffset, cdOffset + cd0Size + 42);
    assert.throws(() => prepareZipArchive(overlapBuf), /overlap/i);
  });
});
