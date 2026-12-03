import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AffectedService, Snapshot } from '../src/types.js';
import { analyzeImpact, EMPTY_CONSUMERS_WARNING } from '../src/m2/index.js';

/**
 * T13 repeatable comparison: Sakshi's hand-checked expectations vs the M2 engine.
 *
 * The files in tests/expected/ are read as written and are never edited by this test.
 * Each file is parsed for: changed service, change type, counts, and the
 * "Expected Affected Services" table (component, label, hops, path_edges, limiting edge).
 *
 * Assumptions the expectations were written under (docs/04, docs/10), all UNCONFIRMED:
 *  1. Schema incompatible reaches Data edges on the first hop (matters for CH007).
 *  2. Label order is High > Degraded > Uncertain.
 *  3. The changed service itself is not listed in `affected`.
 *
 * Tie-path assumption: when several paths reach a service with the same weakest-link
 * label, the shortest path wins. In CH010, S038 is reachable in 2 hops (via L064, L067)
 * and in 3 hops (via L064, L056, L068), both Uncertain; the expected answer is the 2 hop path.
 * Likewise S037 is reached again through the S037 <-> S032 cycle, but a revisit that does
 * not improve the label is ignored, so the cycle ends.
 *
 * If a case fails, that is a finding to report to Dev. Do not edit the expectation to make it pass.
 */

const CASES = ['CH001', 'CH003', 'CH007', 'CH010', 'CH014'];
const snapshot: Snapshot = JSON.parse(readFileSync(resolve('snapshot.json'), 'utf8'));

interface Expected {
  changeId: string;
  component: string;
  changeType: string;
  counts: { High: number; Degraded: number; Uncertain: number };
  rows: AffectedService[];
  expectsEmptyNote: boolean;
}

function parseExpected(changeId: string): Expected {
  const text = readFileSync(resolve('tests/expected', `${changeId}.md`), 'utf8');

  const component = /\*\*Changed service\*\*: `([^`]+)`/.exec(text)?.[1];
  const changeType = /\*\*Change type\*\*: `([^`]+)`/.exec(text)?.[1];
  assert.ok(component, `${changeId}: changed service not found`);
  assert.ok(changeType, `${changeId}: change type not found`);

  const countsMatch = /\*\*Counts\*\*: `High: (\d+)`, `Degraded: (\d+)`, `Uncertain: (\d+)`/.exec(text);
  assert.ok(countsMatch, `${changeId}: counts line not found`);

  const section = text.slice(text.indexOf('## Expected Affected Services'));
  const rows: AffectedService[] = [];
  for (const line of section.split('\n')) {
    const m =
      /^\|\s*`(S\d+)`\s*\|\s*`(High|Degraded|Uncertain)`\s*\|\s*(\d+)\s*\|[^|]*\(`(\[[^\]]*\])`\)\s*\|\s*`([^`]+)`\s*\|\s*$/.exec(
        line
      );
    if (!m) continue;
    rows.push({
      component_id: m[1],
      label: m[2] as AffectedService['label'],
      hops: Number(m[3]),
      path_edges: JSON.parse(m[4]) as string[],
      limiting_edge: m[5] === 'null' ? null : m[5],
    });
  }

  return {
    changeId,
    component: component!,
    changeType: changeType!,
    counts: {
      High: Number(countsMatch![1]),
      Degraded: Number(countsMatch![2]),
      Uncertain: Number(countsMatch![3]),
    },
    rows,
    expectsEmptyNote: text.includes(EMPTY_CONSUMERS_WARNING),
  };
}

describe('T13 hand-check: Sakshi expected files vs M2 engine', () => {
  for (const changeId of CASES) {
    it(`${changeId} matches tests/expected/${changeId}.md`, () => {
      const expected = parseExpected(changeId);
      assert.equal(
        expected.rows.length,
        expected.counts.High + expected.counts.Degraded + expected.counts.Uncertain,
        `${changeId}: parsed table rows must equal the total in the counts line`
      );

      const change = snapshot.changes.find((c) => c.change_id === changeId);
      assert.ok(change, `${changeId} not found in snapshot.json`);
      assert.equal(change.component_id, expected.component, `${changeId}: changed service differs from expected file`);
      assert.equal(change.change_type, expected.changeType, `${changeId}: change type differs from expected file`);

      const result = analyzeImpact(snapshot, {
        change_id: change.change_id,
        component_id: change.component_id,
        change_type: change.change_type,
        urgency: change.urgency,
      });

      assert.deepEqual(result.counts, expected.counts, `${changeId}: label counts differ`);

      const actualById = new Map(result.affected.map((a) => [a.component_id, a]));
      assert.equal(actualById.size, result.affected.length, `${changeId}: engine listed a service twice`);
      assert.deepEqual(
        [...actualById.keys()].sort(),
        expected.rows.map((r) => r.component_id).sort(),
        `${changeId}: set of affected services differs`
      );

      for (const row of expected.rows) {
        const actual = actualById.get(row.component_id)!;
        assert.deepEqual(
          {
            label: actual.label,
            hops: actual.hops,
            path_edges: actual.path_edges,
            limiting_edge: actual.limiting_edge,
          },
          { label: row.label, hops: row.hops, path_edges: row.path_edges, limiting_edge: row.limiting_edge },
          `${changeId}: ${row.component_id} differs`
        );
      }

      assert.ok(
        !result.affected.some((a) => a.component_id === change.component_id),
        `${changeId}: changed service must not be listed in affected (assumption 3)`
      );

      if (expected.expectsEmptyNote) {
        assert.equal(result.affected.length, 0);
        assert.ok(result.warnings.includes(EMPTY_CONSUMERS_WARNING), `${changeId}: empty-result warning missing`);
      }
    });
  }
});
