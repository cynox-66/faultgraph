import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateBrief } from '../src/m3b/brief.js';
import type { EngineResult, Snapshot } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const snapshot = JSON.parse(fs.readFileSync(path.join(repoRoot, 'snapshot.json'), 'utf8')) as Snapshot;
const ch009 = JSON.parse(fs.readFileSync(path.join(repoRoot, 'fixtures/ch009.result.json'), 'utf8')) as EngineResult;

describe('TEST NEXT block in the brief', () => {
  it('lists the first-hop edge by its contract type and the uncertain links', () => {
    const brief = generateBrief(snapshot, ch009);
    const lines = brief.split('\n');
    const idx = lines.findIndex((l) => l.startsWith('TEST NEXT'));
    assert.ok(idx > 0, 'TEST NEXT block present');
    assert.ok(idx < lines.findIndex((l) => l.startsWith('CHECKS ')), 'before CHECKS');
    assert.match(lines[idx + 1] ?? '', /First hop L008 .*Event.*replay old and new message versions/);
    assert.match(brief, /Uncertain link L097 .*confirm the link exists/);
    assert.match(brief, /Uncertain link L030/);
  });

  it('never claims safety and invents no test or file names', () => {
    const block = generateBrief(snapshot, ch009).split('\n').filter((l) => l.startsWith('TEST NEXT') || l.startsWith('- First hop') || l.startsWith('- Uncertain link')).join('\n');
    assert.ok(!/guarantee|will not break|\.test\.|\.ts\b/i.test(block));
    assert.match(block, /does not show a change is safe/);
  });

  it('is omitted when no consumers are found, and obeys maxTestNext', () => {
    const empty: EngineResult = { ...ch009, affected: [], counts: { High: 0, Degraded: 0, Uncertain: 0 }, verify_first: [] };
    assert.ok(!generateBrief(snapshot, empty).includes('TEST NEXT'));
    const capped = generateBrief(snapshot, ch009, { maxTestNext: 1 });
    assert.match(capped, /- 2 more links not shown\./);
  });
});
