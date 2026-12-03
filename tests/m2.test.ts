import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type {
  AffectedService,
  ChangeInput,
  ContractType,
  DependencyRow,
  EngineResult,
  LabelOrder,
  RiskLabel,
  RulesConfig,
  Snapshot,
} from '../src/types.js';
import {
  analyzeImpact,
  analyzeImpactCore,
  DEFAULT_RULES,
  EMPTY_CONSUMERS_WARNING,
} from '../src/m2/index.js';

const snapshot: Snapshot = JSON.parse(readFileSync(resolve('snapshot.json'), 'utf8'));
const ch009Fixture = JSON.parse(readFileSync(resolve('fixtures/ch009.result.json'), 'utf8'));
const practice36Snapshot = JSON.parse(
  readFileSync(resolve('tests/snapshots/practice-36.snapshot.json'), 'utf8')
);

/**
 * Genuinely independent reference implementation (T3):
 * Enumerates EVERY simple directed path (provider -> consumer) via recursive DFS
 * and selects the strongest path per service by weakest-link label, fewest hops,
 * then lowest edge_id sequence. Does not call production engine helpers.
 */
function referenceEnumerateAllSimplePaths(
  snap: Snapshot,
  change: ChangeInput,
  rules: RulesConfig
): Map<string, AffectedService> {
  const rankOf = (label: RiskLabel): number => {
    if (label === 'High') return 3;
    if (rules.label_order === 'High>Degraded>Uncertain') {
      return label === 'Degraded' ? 2 : 1;
    }
    return label === 'Uncertain' ? 2 : 1;
  };

  const labelOfEdge = (edge: DependencyRow): RiskLabel => {
    if (
      !edge.strength ||
      edge.strength === 'Unknown' ||
      !edge.evidence ||
      edge.evidence === 'Unknown' ||
      edge.evidence === 'Inferred'
    ) {
      return 'Uncertain';
    }
    if (edge.strength === 'Hard') return 'High';
    if (edge.strength === 'Soft') return 'Degraded';
    return 'Uncertain';
  };

  const allowedFirstHop = (ct: ContractType): boolean => {
    switch (change.change_type) {
      case 'Unavailable':
        return true;
      case 'API incompatible':
        return ct === 'API';
      case 'Data incompatible':
        return ct === 'Data';
      case 'Event incompatible':
        return ct === 'Event';
      case 'Auth incompatible':
        return ct === 'Auth';
      case 'Schema incompatible':
        return rules.schema_incompatible_first_hop_types.includes(ct);
      default:
        throw new Error(`Unknown change_type in reference: ${change.change_type}`);
    }
  };

  const bestByService = new Map<string, AffectedService>();

  const isBetter = (cand: AffectedService, prev: AffectedService): boolean => {
    const rDiff = rankOf(cand.label) - rankOf(prev.label);
    if (rDiff !== 0) return rDiff > 0;
    if (cand.hops !== prev.hops) return cand.hops < prev.hops;
    for (let i = 0; i < Math.min(cand.path_edges.length, prev.path_edges.length); i++) {
      if (cand.path_edges[i] !== prev.path_edges[i]) {
        return cand.path_edges[i] < prev.path_edges[i];
      }
    }
    return cand.path_edges.length < prev.path_edges.length;
  };

  const visited = new Set<string>([change.component_id]);

  function dfs(
    currentNode: string,
    currentLabel: RiskLabel,
    currentLimiting: string | null,
    edgeTrail: string[]
  ): void {
    for (const edge of snap.dependencies) {
      if (edge.provider_id !== currentNode) continue;
      if (visited.has(edge.consumer_id)) continue;
      if (edgeTrail.length === 0 && !allowedFirstHop(edge.contract_type)) continue;

      const eLabel = labelOfEdge(edge);
      const nextLabel = rankOf(eLabel) < rankOf(currentLabel) ? eLabel : currentLabel;
      const nextLimiting =
        nextLabel === 'High'
          ? null
          : rankOf(eLabel) < rankOf(currentLabel)
            ? edge.edge_id
            : currentLimiting;

      const nextTrail = [...edgeTrail, edge.edge_id];
      const candidate: AffectedService = {
        component_id: edge.consumer_id,
        label: nextLabel,
        hops: nextTrail.length,
        path_edges: nextTrail,
        limiting_edge: nextLimiting,
      };

      const prev = bestByService.get(edge.consumer_id);
      if (!prev || isBetter(candidate, prev)) {
        bestByService.set(edge.consumer_id, candidate);
      }

      visited.add(edge.consumer_id);
      dfs(edge.consumer_id, nextLabel, nextLimiting, nextTrail);
      visited.delete(edge.consumer_id);
    }
  }

  dfs(change.component_id, 'High', null, []);
  return bestByService;
}

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const arr = [...items];
  let s = seed >>> 0;
  const nextRand = (): number => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

describe('M2 deterministic impact engine — core tests (T2-T8)', () => {
  it('T2/Fixture: CH009 full result (including verify_first) matches fixtures/ch009.result.json exactly', () => {
    const ch009 = snapshot.changes.find((c) => c.change_id === 'CH009');
    assert.ok(ch009, 'CH009 must exist in snapshot.json');

    const result = analyzeImpact(snapshot, {
      change_id: ch009.change_id,
      component_id: ch009.component_id,
      change_type: ch009.change_type,
      urgency: ch009.urgency,
    });

    const { _note: _ignoredNote, ...expectedWithoutNote } = ch009Fixture;
    assert.deepEqual(result, expectedWithoutNote);
  });

  it('T2 Regression: all 36 practice changes match the saved regression snapshot', () => {
    assert.equal(practice36Snapshot.snapshot_id, snapshot.snapshot_id);
    assert.equal(practice36Snapshot.results.length, 36);

    const actual = snapshot.changes.map((ch) =>
      analyzeImpact(snapshot, {
        change_id: ch.change_id,
        component_id: ch.component_id,
        change_type: ch.change_type,
        urgency: ch.urgency,
      })
    );
    assert.deepEqual(actual, practice36Snapshot.results);
  });

  it('T3 Cross-check: exhaustive simple-path enumeration agrees on all 36 practice changes under both label orders (72 runs)', () => {
    assert.equal(snapshot.changes.length, 36);
    const orders: LabelOrder[] = ['High>Degraded>Uncertain', 'High>Uncertain>Degraded'];

    for (const label_order of orders) {
      const rules: RulesConfig = { ...DEFAULT_RULES, label_order };
      for (const ch of snapshot.changes) {
        const engineRes = analyzeImpactCore(
          snapshot,
          {
            change_id: ch.change_id,
            component_id: ch.component_id,
            change_type: ch.change_type,
            urgency: ch.urgency,
          },
          rules
        );

        const refMap = referenceEnumerateAllSimplePaths(snapshot, ch, rules);
        assert.equal(
          engineRes.affected.length,
          refMap.size,
          `Affected count mismatch on ${ch.change_id} (${label_order})`
        );

        for (const item of engineRes.affected) {
          const expected = refMap.get(item.component_id);
          assert.ok(expected, `Unexpected service ${item.component_id} in ${ch.change_id}`);
          assert.deepEqual(
            item,
            expected,
            `Mismatch on ${ch.change_id} service ${item.component_id} (${label_order})`
          );
        }
      }
    }
  });

  it('T7 Rules: flipping label order changes 4 practice changes and 14 labels; schema mapping changes empty count (19 to 23)', () => {
    const changedChangeIds: string[] = [];
    let changedLabelCount = 0;

    for (const ch of snapshot.changes) {
      const a = analyzeImpactCore(snapshot, ch, { label_order: 'High>Degraded>Uncertain' });
      const b = analyzeImpactCore(snapshot, ch, { label_order: 'High>Uncertain>Degraded' });

      const mapA = new Map(a.affected.map((x) => [x.component_id, x.label]));
      const mapB = new Map(b.affected.map((x) => [x.component_id, x.label]));
      let diffs = 0;
      for (const [id, lbl] of mapA.entries()) {
        if (mapB.get(id) !== lbl) diffs += 1;
      }
      if (diffs > 0) {
        changedChangeIds.push(ch.change_id);
        changedLabelCount += diffs;
      }
    }

    assert.deepEqual(changedChangeIds, ['CH009', 'CH011', 'CH013', 'CH027']);
    assert.equal(changedLabelCount, 14);

    // Under default Schema = ['Data'], 22 practice changes have no downstream consumers.
    const emptyUnderData = snapshot.changes.filter(
      (ch) => analyzeImpactCore(snapshot, ch, { schema_incompatible_first_hop_types: ['Data'] }).affected.length === 0
    ).length;
    assert.equal(emptyUnderData, 22);

    // Vary schema first-hop mappings across empty vs all contract types (range 19..23).
    const emptyUnderNone = snapshot.changes.filter(
      (ch) => analyzeImpactCore(snapshot, ch, { schema_incompatible_first_hop_types: [] }).affected.length === 0
    ).length;
    const emptyUnderAll = snapshot.changes.filter(
      (ch) =>
        analyzeImpactCore(snapshot, ch, {
          schema_incompatible_first_hop_types: ['API', 'Data', 'Event', 'Auth'],
        }).affected.length === 0
    ).length;
    assert.equal(emptyUnderAll, 19);
    assert.equal(emptyUnderNone, 23);

    // root_listed_in_affected toggle adds root at hop 0 with High label and null limiting_edge.
    const ch009 = snapshot.changes.find((c) => c.change_id === 'CH009')!;
    const withRoot = analyzeImpactCore(snapshot, ch009, { root_listed_in_affected: true });
    assert.equal(withRoot.affected.length, 21);
    assert.equal(withRoot.counts.High, 1);
    assert.deepEqual(withRoot.affected[0], {
      component_id: 'S006',
      label: 'High',
      hops: 0,
      path_edges: [],
      limiting_edge: null,
    });
  });

  it('T5 Cycles: terminates on both real cycles (S042<->S047 and S032<->S037) and synthetic cycles with self-loop', () => {
    // Real cycle 1: S042 <-> S047 via CH009 and direct changes on S042 and S047
    const ch009 = analyzeImpactCore(snapshot, snapshot.changes.find((c) => c.change_id === 'CH009')!);
    assert.ok(ch009.affected.some((a) => a.component_id === 'S042'));
    assert.ok(ch009.affected.some((a) => a.component_id === 'S047'));

    const s042Res = analyzeImpactCore(snapshot, { component_id: 'S042', change_type: 'Unavailable' });
    assert.ok(s042Res.affected.some((a) => a.component_id === 'S047'));
    assert.equal(s042Res.affected.some((a) => a.component_id === 'S042'), false);

    // Real cycle 2: S032 <-> S037
    const s032Res = analyzeImpactCore(snapshot, { component_id: 'S032', change_type: 'Unavailable' });
    assert.ok(s032Res.affected.some((a) => a.component_id === 'S037'));
    assert.equal(s032Res.affected.some((a) => a.component_id === 'S032'), false);

    const s037Res = analyzeImpactCore(snapshot, { component_id: 'S037', change_type: 'Unavailable' });
    assert.ok(s037Res.affected.some((a) => a.component_id === 'S032'));
    assert.equal(s037Res.affected.some((a) => a.component_id === 'S037'), false);

    // Synthetic 3-node cycle + self-loop + edge returning to root
    const synthetic: Snapshot = {
      snapshot_id: 'synthetic-cycle',
      components: ['A', 'B', 'C'].map((id) => ({
        component_id: id,
        name: `svc-${id}`,
        domain: 'Test',
        type: 'Service',
        criticality: 'Tier 1',
        version: '1.0',
        owner: 'Team T',
      })),
      dependencies: [
        { edge_id: 'E1', provider_id: 'A', consumer_id: 'B', contract_type: 'API', strength: 'Hard', evidence: 'Confirmed' },
        { edge_id: 'E2', provider_id: 'B', consumer_id: 'C', contract_type: 'API', strength: 'Soft', evidence: 'Confirmed' },
        { edge_id: 'E3', provider_id: 'C', consumer_id: 'A', contract_type: 'API', strength: 'Hard', evidence: 'Confirmed' },
        { edge_id: 'E4', provider_id: 'B', consumer_id: 'B', contract_type: 'API', strength: 'Hard', evidence: 'Confirmed' },
        { edge_id: 'E5', provider_id: 'C', consumer_id: 'B', contract_type: 'API', strength: 'Hard', evidence: 'Confirmed' },
      ],
      telemetry: [],
      changes: [],
    };

    const synRes = analyzeImpactCore(synthetic, { component_id: 'A', change_type: 'Unavailable' });
    assert.equal(synRes.affected.length, 2);
    assert.deepEqual(
      synRes.affected.map((x) => [x.component_id, x.label, x.hops]),
      [
        ['B', 'High', 1],
        ['C', 'Degraded', 2],
      ]
    );
  });

  it('Multi-path widest-path: stronger longer path overrides weaker shorter path discovered first', () => {
    const multiPathSnap: Snapshot = {
      snapshot_id: 'synthetic-multipath',
      components: ['Root', 'Mid1', 'Mid2', 'Target'].map((id) => ({
        component_id: id,
        name: id,
        domain: 'Test',
        type: 'Service',
        criticality: 'Tier 1',
        version: '1.0',
        owner: 'Team T',
      })),
      dependencies: [
        // Direct 1-hop weak path (Uncertain) placed first in dependency array
        { edge_id: 'E01', provider_id: 'Root', consumer_id: 'Target', contract_type: 'API', strength: 'Unknown', evidence: 'Inferred' },
        // Indirect 3-hop strong path (High) via Mid1 -> Mid2 -> Target
        { edge_id: 'E02', provider_id: 'Root', consumer_id: 'Mid1', contract_type: 'API', strength: 'Hard', evidence: 'Confirmed' },
        { edge_id: 'E03', provider_id: 'Mid1', consumer_id: 'Mid2', contract_type: 'Event', strength: 'Hard', evidence: 'Observed' },
        { edge_id: 'E04', provider_id: 'Mid2', consumer_id: 'Target', contract_type: 'Data', strength: 'Hard', evidence: 'Confirmed' },
      ],
      telemetry: [],
      changes: [],
    };

    const res = analyzeImpactCore(multiPathSnap, { component_id: 'Root', change_type: 'API incompatible' });
    const target = res.affected.find((a) => a.component_id === 'Target');
    assert.ok(target);
    assert.equal(target.label, 'High');
    assert.equal(target.hops, 3);
    assert.deepEqual(target.path_edges, ['E02', 'E03', 'E04']);
    assert.equal(target.limiting_edge, null);
  });

  it('T4 Invariants: shuffling dependency rows 20 times produces identical output across all 36 changes', () => {
    const baseline: EngineResult[] = snapshot.changes.map((ch) => analyzeImpactCore(snapshot, ch));

    for (let trial = 1; trial <= 20; trial++) {
      const shuffled: Snapshot = {
        ...snapshot,
        dependencies: seededShuffle(snapshot.dependencies, trial * 97 + 13),
      };
      for (let i = 0; i < snapshot.changes.length; i++) {
        const res = analyzeImpactCore(shuffled, snapshot.changes[i]);
        assert.deepEqual(res, baseline[i], `Shuffle trial ${trial} differed on ${snapshot.changes[i].change_id}`);
      }
    }
  });

  it('T4 Invariants: confirming an Uncertain edge never lowers any service label', () => {
    const rank = (l: RiskLabel | undefined, order: LabelOrder): number => {
      if (!l) return 0;
      if (l === 'High') return 3;
      if (order === 'High>Degraded>Uncertain') return l === 'Degraded' ? 2 : 1;
      return l === 'Uncertain' ? 2 : 1;
    };

    const uncertainEdges = snapshot.dependencies.filter(
      (d) => d.strength === 'Unknown' || d.evidence === 'Inferred' || d.evidence === 'Unknown'
    );

    const ch009 = snapshot.changes.find((c) => c.change_id === 'CH009')!;
    const order: LabelOrder = 'High>Degraded>Uncertain';
    const baseRes = analyzeImpactCore(snapshot, ch009, { label_order: order });
    const baseMap = new Map(baseRes.affected.map((a) => [a.component_id, a.label]));

    for (const edge of uncertainEdges) {
      const confirmedVariants: Array<'Hard' | 'Soft'> =
        edge.strength === 'Unknown' ? ['Hard', 'Soft'] : [edge.strength];

      for (const confirmedStrength of confirmedVariants) {
        const perturbed: Snapshot = {
          ...snapshot,
          dependencies: snapshot.dependencies.map((d) =>
            d.edge_id === edge.edge_id
              ? { ...d, strength: confirmedStrength, evidence: 'Confirmed' }
              : d
          ),
        };
        const nextRes = analyzeImpactCore(perturbed, ch009, { label_order: order });
        const nextMap = new Map(nextRes.affected.map((a) => [a.component_id, a.label]));

        for (const [svc, baseLabel] of baseMap.entries()) {
          const nextLabel = nextMap.get(svc);
          assert.ok(
            rank(nextLabel, order) >= rank(baseLabel, order),
            `Confirming ${edge.edge_id} as ${confirmedStrength} lowered ${svc} from ${baseLabel} to ${String(nextLabel)}`
          );
        }
      }
    }
  });

  it('T8 Unseen: typed change on a service not in the 36 practice changes runs accurately in under 1 second', () => {
    const practiceComponentIds = new Set(snapshot.changes.map((c) => c.component_id));
    const unseenService = snapshot.components.find(
      (c) =>
        !practiceComponentIds.has(c.component_id) &&
        snapshot.dependencies.some((d) => d.provider_id === c.component_id)
    );
    assert.ok(unseenService, 'Expected at least one unseen service with downstream dependencies');

    const start = performance.now();
    const res = analyzeImpact(snapshot, {
      component_id: unseenService.component_id,
      change_type: 'Unavailable',
    });
    const elapsedMs = performance.now() - start;

    assert.equal(res.change.component_id, unseenService.component_id);
    assert.equal(res.change.change_type, 'Unavailable');
    assert.equal(res.change.change_id, undefined);
    assert.ok(res.affected.length > 0, 'Expected non-empty downstream for unseen service benchmark');
    assert.ok(elapsedMs < 1000, `Expected < 1000ms, got ${elapsedMs.toFixed(2)}ms`);

    const refMap = referenceEnumerateAllSimplePaths(
      snapshot,
      { component_id: unseenService.component_id, change_type: 'Unavailable' },
      DEFAULT_RULES
    );
    assert.equal(res.affected.length, refMap.size);
  });

  it('Verify-first: evaluates both Hard and Soft for Unknown-strength edges and handles absent scenario', () => {
    // Diamond: Root -> Target has a Degraded fallback (Soft/Confirmed) AND an Unknown/Observed edge.
    // Confirming Unknown as Soft leaves Target Degraded, while confirming as Hard upgrades Target to High.
    const diamondSnap: Snapshot = {
      snapshot_id: 'synthetic-verify-first',
      components: ['Root', 'Mid', 'Target'].map((id) => ({
        component_id: id,
        name: id,
        domain: 'Test',
        type: 'Service',
        criticality: 'Tier 1',
        version: '1.0',
        owner: 'Team T',
      })),
      dependencies: [
        { edge_id: 'E1', provider_id: 'Root', consumer_id: 'Mid', contract_type: 'API', strength: 'Hard', evidence: 'Confirmed' },
        { edge_id: 'E2', provider_id: 'Mid', consumer_id: 'Target', contract_type: 'API', strength: 'Unknown', evidence: 'Observed' },
        { edge_id: 'E3', provider_id: 'Root', consumer_id: 'Target', contract_type: 'API', strength: 'Soft', evidence: 'Confirmed' },
      ],
      telemetry: [],
      changes: [],
    };

    const res = analyzeImpact(diamondSnap, { component_id: 'Root', change_type: 'Unavailable' });
    assert.deepEqual(res.verify_first, [
      {
        edge_id: 'E2',
        score: 1,
        if_confirmed_changes: ['Target'],
        if_absent_changes: [],
      },
    ]);
  });

  it('Verify-first: returns empty array for empty-downstream changes and is shuffle-invariant', () => {
    const ch009 = snapshot.changes.find((c) => c.change_id === 'CH009')!;
    const base = analyzeImpact(snapshot, ch009);
    const shuffled: Snapshot = {
      ...snapshot,
      dependencies: seededShuffle(snapshot.dependencies, 2026),
    };
    const next = analyzeImpact(shuffled, ch009);
    assert.deepEqual(next.verify_first, base.verify_first);

    const emptyChange = snapshot.changes.find((ch) => analyzeImpact(snapshot, ch).affected.length === 0)!;
    assert.deepEqual(analyzeImpact(snapshot, emptyChange).verify_first, []);
  });

  it('T6 Empty & Errors: nonexistent service throws an error; empty result uses exact warning and never says safe', () => {
    assert.throws(
      () => analyzeImpactCore(snapshot, { component_id: 'S999', change_type: 'Unavailable' }),
      /Unknown component_id "S999"/
    );

    assert.throws(
      () => analyzeImpactCore(snapshot, { component_id: 'S006', change_type: 'Bogus change' }),
      /Unsupported change_type/
    );

    // Find a practice change with no downstream consumers
    const emptyChange = snapshot.changes.find(
      (ch) => analyzeImpactCore(snapshot, ch).affected.length === 0
    );
    assert.ok(emptyChange, 'Expected at least one practice change with empty downstream');

    const emptyRes = analyzeImpactCore(snapshot, emptyChange);
    assert.deepEqual(emptyRes.affected, []);
    assert.deepEqual(emptyRes.counts, { High: 0, Degraded: 0, Uncertain: 0 });
    assert.deepEqual(emptyRes.warnings, [EMPTY_CONSUMERS_WARNING]);
    assert.equal(JSON.stringify(emptyRes).toLowerCase().includes('safe'), false);
  });
});
