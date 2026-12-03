import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeSnapshotFingerprint,
  createBuiltInServiceSession,
  createUploadedServiceSession,
  formatMapHeaderChip,
  sha256Hex,
} from '../src/core/mapSession.js';
import { SNAPSHOT_LIMITS, validateSnapshotObject } from '../src/m1/snapshotValidate.js';
import { generateBrief } from '../src/m3b/brief.js';
import { formatBriefForCopy, resolveBriefOutput } from '../src/m3/briefAdapter.js';
import { contrastRatio, extractCssRootVars } from '../src/m3/contrast.js';
import { WorkbenchController } from '../src/m3/controller.js';
import { parseAndValidateUploadedMap } from '../src/m3/mapLoader.js';
import type { Snapshot } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const realSnapshot: Snapshot = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'snapshot.json'), 'utf8')
);
const ch009FixtureBrief = fs.readFileSync(
  path.join(repoRoot, 'fixtures/ch009.brief.txt'),
  'utf8'
);

describe('T19 Web viewer map session, Load map, provenance, offline bundle & WCAG AA contrast', () => {
  it('pure-TS sha256Hex matches node:crypto SHA-256 on vectors and snapshot.json', () => {
    for (const input of ['', 'abc', 'Faultline PS-04', JSON.stringify(realSnapshot)]) {
      const expected = createHash('sha256').update(input, 'utf8').digest('hex');
      assert.equal(sha256Hex(input), expected);
    }
  });

  it('guards CH009 fixture brief and Built-in label strictly to verified built-in session, and tags non-built-in copied text', () => {
    const builtInFingerprint = computeSnapshotFingerprint(realSnapshot);
    const builtInRef = {
      snapshotId: realSnapshot.snapshot_id,
      fingerprint: builtInFingerprint,
    };

    const builtInSession = createBuiltInServiceSession(realSnapshot, '2026-11-28T10:00:00Z');
    assert.match(formatMapHeaderChip(builtInSession), /^Map: Built-in practice map \| ps04-f1cad4b3c1dd \| loaded /);

    // Uploaded map that copies the built-in snapshot_id (even with identical data or tweaked data)
    const forgedCopy: Snapshot = JSON.parse(JSON.stringify(realSnapshot));
    forgedCopy.components[0].name = 'forged-service';
    const uploadedSession = createUploadedServiceSession(
      forgedCopy,
      'spoofed.json',
      '2026-11-28T10:05:00Z'
    );
    assert.equal(uploadedSession.source.origin, 'upload');
    assert.equal(uploadedSession.source.label, 'Uploaded: spoofed.json');
    assert.equal(uploadedSession.source.label.includes('Built-in'), false);

    // Without M3b generator: built-in gets CH009 fixture, uploaded copy does NOT
    const ch009 = realSnapshot.changes.find((c) => c.change_id === 'CH009')!;
    const builtInCtrl = new WorkbenchController({
      snapshot: realSnapshot,
      initialChangeId: 'CH009',
      ch009FixtureBrief,
      session: builtInSession,
      builtInReference: builtInRef,
    });
    assert.equal(builtInCtrl.getState().brief?.source, 'ch009-fixture');
    assert.equal(builtInCtrl.getState().brief?.text, ch009FixtureBrief);

    const forgedCtrl = new WorkbenchController({
      snapshot: forgedCopy,
      initialChangeId: 'CH009',
      ch009FixtureBrief,
      session: uploadedSession,
      builtInReference: builtInRef,
    });
    assert.notEqual(forgedCtrl.getState().brief?.source, 'ch009-fixture');

    // Even if an uploaded file has byte-identical data and snapshot_id, origin !== 'built-in' blocks fixture fallback
    const identicalUploadSession = createUploadedServiceSession(
      realSnapshot,
      'copy-of-builtin.json',
      '2026-11-28T10:06:00Z'
    );
    const identicalUploadCtrl = new WorkbenchController({
      snapshot: realSnapshot,
      initialChangeId: 'CH009',
      ch009FixtureBrief,
      session: identicalUploadSession,
      builtInReference: builtInRef,
    });
    assert.notEqual(identicalUploadCtrl.getState().brief?.source, 'ch009-fixture');

    // Copy text: built-in CH009 brief stays byte-identical to fixture; non-built-in prepends MAP line
    const builtInGen = resolveBriefOutput(
      realSnapshot,
      builtInCtrl.getState().result!,
      { generator: generateBrief, session: builtInSession, builtInReference: builtInRef }
    );
    assert.equal(formatBriefForCopy(builtInGen.text, builtInSession), ch009FixtureBrief);

    const uploadedCopied = formatBriefForCopy(builtInGen.text, uploadedSession);
    assert.ok(
      uploadedCopied.startsWith(`MAP: ${uploadedSession.id} (Uploaded: spoofed.json)\n`)
    );
    assert.ok(ch009);
  });

  it('parseAndValidateUploadedMap rejects >10 MiB before parse, invalid JSON, and phantom services, and supports 0-practice-change maps', () => {
    const tooBig = parseAndValidateUploadedMap(
      'huge.json',
      SNAPSHOT_LIMITS.maxBytes + 1,
      '{not parsed}'
    );
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) {
      assert.match(tooBig.lines[0], /exceeding the 10 MiB limit/);
    }

    const badJson = parseAndValidateUploadedMap('bad.json', 12, '{broken');
    assert.equal(badJson.ok, false);
    if (!badJson.ok) {
      assert.match(badJson.headline, /Invalid JSON/);
    }

    const phantom: Snapshot = JSON.parse(JSON.stringify(realSnapshot));
    phantom.dependencies[0].consumer_id = 'S999';
    const phantomText = JSON.stringify(phantom);
    const phantomRes = parseAndValidateUploadedMap(
      'phantom.json',
      Buffer.byteLength(phantomText),
      phantomText
    );
    assert.equal(phantomRes.ok, false);
    if (!phantomRes.ok) {
      assert.match(phantomRes.lines[0], /^Dependencies row 1: .*S999/);
    }

    // 0-practice-change map validates cleanly and controller starts in custom mode
    const zeroChanges: Snapshot = {
      snapshot_id: 'custom-zero-changes',
      components: [
        {
          component_id: 'A1',
          name: 'alpha',
          domain: 'Core',
          type: 'Service',
          criticality: 'Tier 0',
          version: '1.0',
          owner: 'Team A',
        },
        {
          component_id: 'B1',
          name: 'beta',
          domain: 'Core',
          type: 'Service',
          criticality: 'Tier 1',
          version: '1.0',
          owner: 'Team B',
        },
      ],
      dependencies: [
        {
          edge_id: 'E1',
          provider_id: 'A1',
          consumer_id: 'B1',
          contract_type: 'API',
          strength: 'Hard',
          evidence: 'Confirmed',
        },
      ],
      telemetry: [],
      changes: [],
    };
    const zeroText = JSON.stringify(zeroChanges);
    const zeroRes = parseAndValidateUploadedMap(
      'zero.json',
      Buffer.byteLength(zeroText),
      zeroText
    );
    assert.equal(zeroRes.ok, true);
    if (zeroRes.ok) {
      const ctrl = new WorkbenchController({
        snapshot: zeroRes.session.snapshot,
        briefGenerator: generateBrief,
        session: zeroRes.session,
      });
      assert.equal(ctrl.getState().mode, 'custom');
      assert.equal(ctrl.getState().result?.affected.length, 1);
    }
  });

  it('file-handling and analysis modules contain zero network calls and src/m3 uses zero persistent browser storage', () => {
    const zeroNetworkFiles = [
      'src/m3/mapLoader.ts',
      'src/m1/snapshotValidate.ts',
      'src/core/mapSession.ts',
      'src/m2/batch.ts',
      'src/m2/whatif.ts',
      'src/m3b/ownerPlan.ts',
    ];
    for (const rel of zeroNetworkFiles) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      assert.equal(/\bfetch\s*\(/.test(content), false, `Unexpected fetch() in ${rel}`);
      assert.equal(
        /\bXMLHttpRequest\b|\bnavigator\.sendBeacon\b|\bWebSocket\b/.test(content),
        false,
        `Unexpected network API in ${rel}`
      );
    }

    const m3Dir = path.join(repoRoot, 'src/m3');
    for (const file of fs.readdirSync(m3Dir)) {
      if (!file.endsWith('.ts')) continue;
      const content = fs.readFileSync(path.join(m3Dir, file), 'utf8');
      assert.equal(
        /\b(localStorage|sessionStorage|indexedDB|document\.cookie)\b/.test(content),
        false,
        `Persistent browser storage API found in src/m3/${file}`
      );
    }
  });

  it('WCAG AA contrast (>= 4.5:1) holds for all CSS text/background pairs and reduced-motion is respected', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'src/m3/styles.css'), 'utf8');
    const vars = extractCssRootVars(css);

    const pairs: Array<[string, string, string]> = [
      ['text-primary on bg-surface', vars['--text-primary'], vars['--bg-surface']],
      ['text-primary on bg-canvas', vars['--text-primary'], vars['--bg-canvas']],
      ['text-primary on bg-subtle', vars['--text-primary'], vars['--bg-subtle']],
      ['text-primary on accent-soft', vars['--text-primary'], vars['--accent-soft']],
      ['text-secondary on bg-surface', vars['--text-secondary'], vars['--bg-surface']],
      ['text-secondary on bg-subtle', vars['--text-secondary'], vars['--bg-subtle']],
      ['text-muted on bg-surface', vars['--text-muted'], vars['--bg-surface']],
      ['text-muted on bg-canvas', vars['--text-muted'], vars['--bg-canvas']],
      ['text-muted on bg-subtle', vars['--text-muted'], vars['--bg-subtle']],
      ['btn-primary on-accent on accent', vars['--on-accent'], vars['--accent']],
      ['btn-primary on-accent on accent-hover', vars['--on-accent'], vars['--accent-hover']],
      ['accent link on bg-surface', vars['--accent'], vars['--bg-surface']],
      ['accent link on bg-canvas', vars['--accent'], vars['--bg-canvas']],
      ['active pill on-strong on text-primary', vars['--on-strong'], vars['--text-primary']],
      ['risk-high pill', vars['--risk-high-text'], vars['--risk-high-bg']],
      ['risk-degraded pill', vars['--risk-degraded-text'], vars['--risk-degraded-bg']],
      ['risk-uncertain pill', vars['--risk-uncertain-text'], vars['--risk-uncertain-bg']],
      ['risk-root pill', vars['--risk-root-text'], vars['--risk-root-bg']],
    ];

    for (const [label, fg, bg] of pairs) {
      assert.ok(fg && bg, `Missing CSS variable for ${label}`);
      const r = contrastRatio(fg, bg);
      assert.ok(r >= 4.5, `Contrast ratio ${r.toFixed(2)} < 4.5 for ${label} (${fg} on ${bg})`);
    }

    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    const graphViewSrc = fs.readFileSync(path.join(repoRoot, 'src/m3/graphView.ts'), 'utf8');
    assert.match(graphViewSrc, /prefers-reduced-motion:\s*reduce/);
  });

  it('built dist/web/index.html is <10 MiB, has zero node:crypto/externalized strings, and contains no http(s) URLs besides SVG namespace', (t) => {
    const htmlPath = path.join(repoRoot, 'dist/web/index.html');
    assert.equal(fs.existsSync(htmlPath), true, 'Run npm run build:web first');
    const sizeBytes = fs.statSync(htmlPath).size;
    t.diagnostic(`dist/web/index.html size: ${sizeBytes} bytes (${(sizeBytes / 1024).toFixed(1)} KiB)`);
    assert.ok(sizeBytes < 10 * 1024 * 1024, `Bundle ${sizeBytes} exceeds 10 MiB`);

    const html = fs.readFileSync(htmlPath, 'utf8');
    assert.equal(html.includes('node:crypto'), false, 'Bundle must not contain node:crypto');
    assert.equal(
      html.includes('externalized'),
      false,
      'Bundle must not contain Vite externalized-module warnings'
    );

    const urls = [...new Set(html.match(/https?:\/\/[^\s"'<>`\\)]+/g) ?? [])];
    const disallowed = urls.filter((u) => u !== 'http://www.w3.org/2000/svg');
    assert.deepEqual(
      disallowed,
      [],
      `Found unexpected http(s) URL(s) in dist/web/index.html: ${disallowed.join(', ')}`
    );

    // Direct check that browser-safe validator executes cleanly
    assert.equal(validateSnapshotObject(realSnapshot).ok, true);
  });
});
