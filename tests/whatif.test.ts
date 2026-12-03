import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeImpact } from '../src/m2/index.js';
import {
  compareWhatIf,
  formatWhatIfText,
  WHAT_IF_HYPOTHETICAL_NOTICE,
} from '../src/m2/whatif.js';
import type { Snapshot } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const realSnapshot: Snapshot = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'snapshot.json'), 'utf8')
);

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object') {
    Object.freeze(obj);
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      deepFreeze((obj as Record<string, unknown>)[key]);
    }
  }
  return obj;
}

function sha256Json(v: unknown): string {
  return createHash('sha256').update(JSON.stringify(v)).digest('hex');
}

function diffIdsFromResult(res: ReturnType<typeof compareWhatIf>): Set<string> {
  return new Set([
    ...res.diff.added,
    ...res.diff.removed,
    ...res.diff.relabelled.map((r) => r.component_id),
  ]);
}

describe('T17 Hypothetical edge what-if comparison (src/m2/whatif.ts)', () => {
  it('never mutates input snapshot (deepFreeze + sha256) and formats hypothetical text notice', () => {
    const snapCopy = deepFreeze(JSON.parse(JSON.stringify(realSnapshot)) as Snapshot);
    const beforeHash = sha256Json(snapCopy);
    const ch009 = snapCopy.changes.find((c) => c.change_id === 'CH009')!;

    const res = compareWhatIf(snapCopy, ch009, undefined, {
      edge_id: 'L097',
      assume: 'confirm-as-hard',
    });

    assert.equal(res.snapshot_unchanged, true);
    assert.equal(sha256Json(snapCopy), beforeHash);
    assert.deepEqual(res.diff.relabelled, [
      { component_id: 'S052', from: 'Uncertain', to: 'Degraded' },
      { component_id: 'S058', from: 'Uncertain', to: 'Degraded' },
      { component_id: 'S059', from: 'Uncertain', to: 'Degraded' },
    ]);

    const text = formatWhatIfText(res);
    assert.ok(text.startsWith(WHAT_IF_HYPOTHETICAL_NOTICE));
  });

  it('rejects unknown edges, already-established edges, and disallowed strength transitions', () => {
    const ch009 = realSnapshot.changes.find((c) => c.change_id === 'CH009')!;

    assert.throws(
      () => compareWhatIf(realSnapshot, ch009, undefined, { edge_id: 'L999', assume: 'absent' }),
      /Unknown edge_id "L999"/
    );

    // L008 is Soft/Confirmed (established -> not Uncertain)
    assert.throws(
      () => compareWhatIf(realSnapshot, ch009, undefined, { edge_id: 'L008', assume: 'confirm' }),
      /already established/
    );

    // L030 is Hard/Inferred (known Hard -> confirm-as-soft/hard forbidden)
    assert.throws(
      () =>
        compareWhatIf(realSnapshot, ch009, undefined, {
          edge_id: 'L030',
          assume: 'confirm-as-soft',
        }),
      /strength is already Hard/
    );

    // L097 is Unknown/Observed -> 'confirm' forbidden; must use confirm-as-hard or confirm-as-soft
    assert.throws(
      () => compareWhatIf(realSnapshot, ch009, undefined, { edge_id: 'L097', assume: 'confirm' }),
      /confirm-as-hard/
    );
  });

  it('matches verify_first sets across CH009 and ALL 36 practice changes with zero mismatches', (t) => {
    const edgeById = new Map(realSnapshot.dependencies.map((d) => [d.edge_id, d]));
    let checkedItems = 0;
    let checkedChanges = 0;

    for (const ch of realSnapshot.changes) {
      const base = analyzeImpact(realSnapshot, {
        change_id: ch.change_id,
        component_id: ch.component_id,
        change_type: ch.change_type,
        urgency: ch.urgency,
      });
      if (base.verify_first.length === 0) continue;
      checkedChanges += 1;

      for (const vf of base.verify_first) {
        checkedItems += 1;
        const edge = edgeById.get(vf.edge_id)!;
        assert.ok(edge);

        const confirmedUnion = new Set<string>();
        if (edge.strength === 'Hard' || edge.strength === 'Soft') {
          const r = compareWhatIf(realSnapshot, ch, undefined, {
            edge_id: vf.edge_id,
            assume: 'confirm',
          });
          for (const id of diffIdsFromResult(r)) confirmedUnion.add(id);
        } else {
          const rHard = compareWhatIf(realSnapshot, ch, undefined, {
            edge_id: vf.edge_id,
            assume: 'confirm-as-hard',
          });
          const rSoft = compareWhatIf(realSnapshot, ch, undefined, {
            edge_id: vf.edge_id,
            assume: 'confirm-as-soft',
          });
          for (const id of diffIdsFromResult(rHard)) confirmedUnion.add(id);
          for (const id of diffIdsFromResult(rSoft)) confirmedUnion.add(id);
        }

        assert.deepEqual(
          [...confirmedUnion].sort(),
          [...vf.if_confirmed_changes].sort(),
          `Confirmed mismatch on ${ch.change_id} edge ${vf.edge_id}`
        );

        const absentRes = compareWhatIf(realSnapshot, ch, undefined, {
          edge_id: vf.edge_id,
          assume: 'absent',
        });
        assert.deepEqual(
          [...diffIdsFromResult(absentRes)].sort(),
          [...vf.if_absent_changes].sort(),
          `Absent mismatch on ${ch.change_id} edge ${vf.edge_id}`
        );
      }
    }

    assert.equal(checkedItems, 21);
    t.diagnostic(
      `Verified what-if consistency against verify_first across ${checkedChanges} practice changes (${checkedItems} items, 0 mismatches)`
    );
  });
});
