import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createBuiltInCodeSession,
  createBuiltInServiceSession,
  createServerCodeSession,
  formatMapHeaderChip,
  hasIncompleteScanNotice,
  INCOMPLETE_SCAN_PREFIX,
} from '../src/core/mapSession.js';
import { imports } from '../src/code/analyze.js';
import { nodeFs } from '../src/code/fs.js';
import { CODE_LIMITS } from '../src/code/limits.js';
import { scanCodebase } from '../src/code/scan.js';
import type { CodeGraph } from '../src/code/types.js';
import {
  buildCodeFocusGraph,
  createOfferMapSwitchState,
  filterCodeFiles,
  parseAndValidateUploadedCodeGraph,
} from '../src/m3/codeGraphModel.js';
import { contrastRatio, extractCssRootVars } from '../src/m3/contrast.js';
import { parseAndValidateUploadedMap } from '../src/m3/mapLoader.js';
import { formatScanAge } from '../src/m3/scanPanel.js';
import {
  validateCapabilitiesPayload,
  validateServerScanEnvelope,
} from '../src/m3/serverClient.js';
import { attachServerNoticesToGraph } from '../src/server/notices.js';
import type { Snapshot } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const sampleCodeGraphText = fs.readFileSync(
  path.join(repoRoot, 'fixtures/code/sample.codegraph.json'),
  'utf8'
);
const sampleCodeGraph: CodeGraph = JSON.parse(sampleCodeGraphText);
const realSnapshotText = fs.readFileSync(path.join(repoRoot, 'snapshot.json'), 'utf8');
const realSnapshot: Snapshot = JSON.parse(realSnapshotText);

describe('T24 Web Codebase mode model, wrong-mode guidance, import-graph boundary (G10), contrast & vocabulary audit (G9)', () => {
  it('validates uploaded codegraphs, enforces 25 MiB cap before parse, and gives wrong-mode guidance in both directions', () => {
    const tooBig = parseAndValidateUploadedCodeGraph(
      'huge.codegraph.json',
      CODE_LIMITS.maxSerializedBytes + 1,
      '{not parsed}'
    );
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) {
      assert.match(tooBig.lines[0], /exceeding the 25 MiB limit/);
    }

    const badJson = parseAndValidateUploadedCodeGraph('bad.json', 10, '{broken');
    assert.equal(badJson.ok, false);

    // Dropping a service snapshot in Codebase mode
    const wrongInCode = parseAndValidateUploadedCodeGraph(
      'snapshot.json',
      Buffer.byteLength(realSnapshotText),
      realSnapshotText
    );
    assert.equal(wrongInCode.ok, false);
    if (!wrongInCode.ok) {
      assert.deepEqual(wrongInCode.lines, [
        'This looks like a service snapshot. Switch to Service map.',
      ]);
    }

    // Dropping a codegraph in Service mode
    const wrongInService = parseAndValidateUploadedMap(
      'sample.codegraph.json',
      Buffer.byteLength(sampleCodeGraphText),
      sampleCodeGraphText
    );
    assert.equal(wrongInService.ok, false);
    if (!wrongInService.ok) {
      assert.deepEqual(wrongInService.lines, [
        'This looks like a codegraph. Switch to Codebase map.',
      ]);
    }

    // Valid sample codegraph passes
    const valid = parseAndValidateUploadedCodeGraph(
      'sample.codegraph.json',
      Buffer.byteLength(sampleCodeGraphText),
      sampleCodeGraphText,
      '2026-11-28T12:00:00Z'
    );
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.session.kind, 'code');
      assert.equal(valid.session.id, sampleCodeGraph.graph_id);
      assert.equal(valid.session.source.label, 'Uploaded: sample.codegraph.json');
    }

    // Built-in fixed-date sample chip wording
    const builtInCode = createBuiltInCodeSession(sampleCodeGraph);
    assert.match(formatMapHeaderChip(builtInCode), /Scanned \(fixed sample date\)/);
  });

  it('builds bounded focus graphs (150-node cap), marks cycle members, filters file lists, and creates offerMapSwitch state', () => {
    const focus = buildCodeFocusGraph(sampleCodeGraph, 'src/core/config.ts', {
      depth: 2,
      includeImports: true,
      includeTypeOnly: true,
    });
    assert.equal(focus.selectedId, 'src/core/config.ts');
    assert.equal(focus.capped, false);
    assert.ok(focus.nodes.some((n) => n.id === 'src/core/config.ts' && n.role === 'selected'));
    assert.ok(focus.nodes.some((n) => n.role === 'importer'));
    assert.ok(focus.cycleMembers.has('src/auth/session.ts'));
    assert.ok(focus.cycleMembers.has('src/auth/tokens.ts'));

    // Synthetic 200-node star graph caps at 150
    const starFiles = ['hub.ts', ...Array.from({ length: 200 }, (_, i) => `leaf-${String(i).padStart(3, '0')}.ts`)];
    const starGraph: CodeGraph = {
      ...sampleCodeGraph,
      files: starFiles.map((id) => ({
        id,
        ext: '.ts',
        bytes: 10,
        lines: 1,
        digest: '0123456789abcdef',
        parse_errors: 0,
      })),
      edges: starFiles.slice(1).map((from) => ({
        from,
        to: 'hub.ts',
        kind: 'import',
        type_only: false,
        line: 1,
      })),
    };
    const cappedFocus = buildCodeFocusGraph(starGraph, 'hub.ts', { nodeCap: 150 });
    assert.equal(cappedFocus.capped, true);
    assert.equal(cappedFocus.nodes.length, 150);
    assert.equal(cappedFocus.totalNodesBeforeCap, 201);

    const filtered = filterCodeFiles(starGraph.files, '', 50);
    assert.equal(filtered.truncated, true);
    assert.equal(filtered.items.length, 50);

    // offerMapSwitch state
    const svcSession = createBuiltInServiceSession(realSnapshot);
    const codeSession = createBuiltInCodeSession(sampleCodeGraph);
    assert.equal(createOfferMapSwitchState(codeSession, codeSession), null);
    const banner = createOfferMapSwitchState(codeSession, svcSession);
    assert.ok(banner);
    assert.match(banner.message, /produced map cg-.*you are viewing ps04-/);
  });

  it('Gate G10: src/m3 import graph cannot reach scanner/extractor/fs/cli/typescript/node: modules, and src/m4 + src/code never import server or network modules', async (t) => {
    const { graph } = await scanCodebase(nodeFs(repoRoot), { includeDirs: ['src'] });

    const forbiddenForM3 = new Set([
      'src/code/scan.ts',
      'src/code/extract.ts',
      'src/code/fs.ts',
      'src/code/cli.ts',
      'src/code/allowedRoots.ts',
    ]);

    const m3Files = graph.files.filter((f) => f.id.startsWith('src/m3/')).map((f) => f.id);
    assert.ok(m3Files.includes('src/m3/main.ts'));
    assert.ok(m3Files.includes('src/m3/codeMode.ts'));

    for (const m3File of m3Files) {
      const reachable = imports(graph, m3File, { depth: 50, includeTypeOnly: true, includeDynamic: true });
      for (const item of reachable.items) {
        assert.equal(
          forbiddenForM3.has(item.id) || item.id.startsWith('src/server/'),
          false,
          `Browser module ${m3File} transitively reaches Node-only module ${item.id} via ${item.path.join(' -> ')}`
        );
      }
      const rawSrc = fs.readFileSync(path.join(repoRoot, m3File), 'utf8');
      assert.equal(/from\s+['"]node:/.test(rawSrc), false, `node: import found in ${m3File}`);
      assert.equal(/from\s+['"]typescript['"]/.test(rawSrc), false, `typescript import found in ${m3File}`);
    }

    // Check browser-safe shared modules as well
    for (const sharedFile of [
      'src/core/mapSession.ts',
      'src/code/types.ts',
      'src/code/limits.ts',
      'src/code/validate.ts',
      'src/code/analyze.ts',
    ]) {
      const rawSrc = fs.readFileSync(path.join(repoRoot, sharedFile), 'utf8');
      assert.equal(/from\s+['"]node:/.test(rawSrc), false, `node: import found in ${sharedFile}`);
      assert.equal(/from\s+['"]typescript['"]/.test(rawSrc), false, `typescript import found in ${sharedFile}`);
    }

    // Check src/m4 and src/code never import src/server or network modules
    const m4AndCode = graph.files
      .filter((f) => f.id.startsWith('src/m4/') || f.id.startsWith('src/code/'))
      .map((f) => f.id);
    for (const f of m4AndCode) {
      const reachable = imports(graph, f, { depth: 50, includeTypeOnly: true, includeDynamic: true });
      assert.equal(
        reachable.items.some((i) => i.id.startsWith('src/server/')),
        false,
        `${f} must not reach src/server/`
      );
    }

    // Verify dist/web/index.html bundle safety (Gate G6 / G8)
    const html = fs.readFileSync(path.join(repoRoot, 'dist/web/index.html'), 'utf8');
    assert.equal(html.includes('createSourceFile'), false, 'Bundle must not contain createSourceFile');
    assert.equal(html.includes('node:crypto'), false, 'Bundle must not contain node:crypto');
    assert.equal(html.includes('child_process'), false, 'Bundle must not contain child_process');
    assert.equal(html.includes('codeload'), false, 'Bundle must not contain codeload');
    assert.equal(html.includes('worker_threads'), false, 'Bundle must not contain worker_threads');
    assert.equal(html.includes('externalized'), false, 'Bundle must not contain Vite externalized warning');

    t.diagnostic(
      `G10 import-graph check passed: ${m3Files.length} src/m3 files checked, 0 forbidden edges, dist/web/index.html=${Buffer.byteLength(html)} bytes`
    );
  });

  it('WCAG AA contrast (>= 4.5:1) holds for all new Codebase mode CSS variables', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'src/m3/styles.css'), 'utf8');
    const vars = extractCssRootVars(css);
    const pairs: Array<[string, string, string]> = [
      ['code-cycle tag', vars['--code-cycle-text'], vars['--code-cycle-bg']],
      ['code-runtime tag', vars['--code-runtime-text'], vars['--code-runtime-bg']],
      ['code-type tag', vars['--code-type-text'], vars['--code-type-bg']],
      ['code-test tag', vars['--code-test-text'], vars['--code-test-bg']],
      ['code-warn banner/tag', vars['--code-warn-text'], vars['--code-warn-bg']],
      ['code-info banner/tag', vars['--code-info-text'], vars['--code-info-bg']],
    ];
    for (const [label, fg, bg] of pairs) {
      assert.ok(fg && bg, `Missing CSS var for ${label}`);
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= 4.5, `Contrast ${ratio.toFixed(2)} < 4.5 for ${label} (${fg} on ${bg})`);
    }
  });

  it('validates server scan envelopes, capabilities, scan age / 24h staleness, and INCOMPLETE SCAN markers', () => {
    const validEnv = validateServerScanEnvelope({
      graph: sampleCodeGraph,
      notices: [],
      incomplete: false,
    });
    assert.equal(validEnv.ok, true);

    // Extra or missing keys rejected with exact 'unexpected server response'
    const extraKey = validateServerScanEnvelope({
      graph: sampleCodeGraph,
      notices: [],
      incomplete: false,
      extra: true,
    });
    assert.deepEqual(extraKey, { ok: false, message: 'unexpected server response' });
    assert.deepEqual(validateServerScanEnvelope(null), {
      ok: false,
      message: 'unexpected server response',
    });

    assert.equal(validateCapabilitiesPayload({ served: false }).served, false);
    const capOk = validateCapabilitiesPayload({
      served: true,
      local_roots: [{ id: 'r0', label: 'Team-SPD' }],
      github: true,
    });
    assert.equal(capOk.served, true);

    // Server session provenance with ref/commit
    const ghGraph: CodeGraph = {
      ...sampleCodeGraph,
      scanned_at: '2026-11-28T10:00:00.000Z',
      source: {
        kind: 'github-url',
        url: 'https://github.com/sindresorhus/ky',
        ref: 'HEAD',
        commit: '3541888878c4d303a8bc2ad61815f4e048f55a5d',
      },
    };
    const srvSession = createServerCodeSession(ghGraph, 'GitHub: sindresorhus/ky');
    assert.match(formatMapHeaderChip(srvSession), /GitHub: sindresorhus\/ky \| HEAD \(3541888\)/);

    const incompleteGraph: CodeGraph = {
      ...sampleCodeGraph,
      warnings: [`${INCOMPLETE_SCAN_PREFIX}1 entry corrupt`, ...sampleCodeGraph.warnings],
    };
    assert.equal(hasIncompleteScanNotice(incompleteGraph), true);
    assert.equal(hasIncompleteScanNotice(sampleCodeGraph), false);

    // Scan age helper: fresh vs >24h unverified
    const now = Date.parse('2026-11-28T12:00:00.000Z');
    const freshAge = formatScanAge('2026-11-28T11:30:00.000Z', now, now);
    assert.equal(freshAge.ageText, 'scanned 30 minutes ago');
    assert.equal(freshAge.unverifiedStale, false);

    const oldMapAge = formatScanAge('2026-11-27T10:00:00.000Z', now, now);
    assert.equal(oldMapAge.unverifiedStale, true);

    const oldPageAge = formatScanAge(
      '2026-11-28T11:30:00.000Z',
      now,
      now - 25 * 3_600_000
    );
    assert.equal(oldPageAge.unverifiedStale, true);

    // Incomplete-scan graph exported as bare JSON preserves graph_id and incomplete notice on re-upload
    const serverEnv = attachServerNoticesToGraph(sampleCodeGraph, [
      '1 archive file(s) exceeded memory safety checks.',
    ]);
    const serialized = JSON.stringify(serverEnv.graph);
    const reuploaded = parseAndValidateUploadedCodeGraph(
      'incomplete-export.codegraph.json',
      Buffer.byteLength(serialized, 'utf8'),
      serialized
    );
    assert.equal(reuploaded.ok, true);
    if (reuploaded.ok) {
      assert.equal(reuploaded.session.graph.graph_id, sampleCodeGraph.graph_id);
      assert.equal(hasIncompleteScanNotice(reuploaded.session.graph), true);
    }
  });

  it('Gate G9 vocabulary audit: code-map modules never use High, Degraded, Uncertain, or risk outside the 3 allowed disclaimer clauses', (t) => {
    const codeMapFiles = [
      'src/code/types.ts',
      'src/code/limits.ts',
      'src/code/validate.ts',
      'src/code/fs.ts',
      'src/code/extract.ts',
      'src/code/scan.ts',
      'src/code/analyze.ts',
      'src/code/cli.ts',
      'src/code/allowedRoots.ts',
      'src/m3/codeGraphModel.ts',
      'src/m3/codeMode.ts',
      'src/m3/scanPanel.ts',
      'src/m3/serverClient.ts',
      'src/m4/codeTools.ts',
      ...fs
        .readdirSync(path.join(repoRoot, 'src/server'))
        .filter((f) => f.endsWith('.ts'))
        .map((f) => `src/server/${f}`),
    ];

    const allowedSnippets = [
      'Static import analysis. This is not a service risk label or an outage prediction.',
      'Static import analysis only. Not a service risk label or an outage prediction.',
      'not service risk labels',
    ];

    const forbiddenRe = /\b(High|Degraded|Uncertain)\b|risk/gi;
    const foundAllowed: string[] = [];

    for (const rel of codeMapFiles) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const matches = line.match(forbiddenRe);
        if (!matches) continue;
        // Strip allowed disclaimer clauses before checking
        let stripped = line;
        let matchedAllowed = false;
        for (const allowed of allowedSnippets) {
          if (stripped.includes(allowed)) {
            stripped = stripped.split(allowed).join('');
            matchedAllowed = true;
          }
        }
        if (matchedAllowed) {
          foundAllowed.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
        const remaining = stripped.match(forbiddenRe);
        assert.equal(
          remaining,
          null,
          `Forbidden service-risk term(s) [${remaining?.join(', ')}] in ${rel}:${i + 1}: ${line.trim()}`
        );
      }
    }

    assert.ok(foundAllowed.length > 0, 'Expected at least one allowed disclaimer clause');
    t.diagnostic(`G9 allowed disclaimer occurrences (${foundAllowed.length}):\n${foundAllowed.join('\n')}`);
  });
});
