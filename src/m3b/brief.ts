import { analyzeImpact } from '../m2/index.js';
import type {
  AffectedService,
  ComponentRow,
  DependencyRow,
  EngineResult,
  LabelOrder,
  RiskLabel,
  Snapshot,
  VerifyFirstItem,
} from '../types.js';

export interface BriefOptions {
  /** Optional set of component IDs whose label flips under the alternate label_order. */
  flipIds?: ReadonlySet<string>;
  /** Maximum number of VERIFY FIRST entries to display (default: 2). */
  maxVerifyFirst?: number;
  /** Max suggestion lines in the TEST NEXT block (default 4). */
  maxTestNext?: number;
}

const LABEL_BLOCKS: ReadonlyArray<{ label: RiskLabel; heading: string }> = [
  { label: 'High', heading: 'HIGH' },
  { label: 'Degraded', heading: 'DEGRADED' },
  { label: 'Uncertain', heading: 'UNCERTAIN' },
];

/** Collapse newlines/control chars so untrusted data fields cannot inject fake sections. */
export function cleanText(value: string | undefined, fallback = 'Unknown'): string {
  if (!value) return fallback;
  const normalized = value.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
  return normalized.length > 0 ? normalized : fallback;
}

function formatEdgeSummary(edge: DependencyRow): string {
  return `${cleanText(edge.edge_id)} (${cleanText(edge.consumer_id)} consumes ${cleanText(edge.provider_id)}, ${cleanText(edge.contract_type)}, ${cleanText(edge.strength)}/${cleanText(edge.evidence)})`;
}

function formatIdList(ids: readonly string[]): string {
  return `[${ids.map((id) => `'${cleanText(id)}'`).join(', ')}]`;
}

function isDegradedEdge(edge: DependencyRow | undefined): boolean {
  return (
    edge !== undefined &&
    edge.strength === 'Soft' &&
    (edge.evidence === 'Confirmed' || edge.evidence === 'Observed')
  );
}

/** Fallback heuristic when the engine cannot be re-run for the opposite label_order. */
export function computeHeuristicFlipIds(
  result: EngineResult,
  edgeById: ReadonlyMap<string, DependencyRow>
): Set<string> {
  const flips = new Set<string>();
  if (result.rules.label_order !== 'High>Degraded>Uncertain') {
    return flips;
  }
  for (const item of result.affected) {
    if (
      item.label === 'Uncertain' &&
      item.path_edges.some((edgeId) => isDegradedEdge(edgeById.get(edgeId)))
    ) {
      flips.add(item.component_id);
    }
  }
  return flips;
}

function computeFlipIds(
  snapshot: Snapshot,
  result: EngineResult,
  edgeById: ReadonlyMap<string, DependencyRow>,
  explicitFlipIds?: ReadonlySet<string>
): Set<string> {
  if (explicitFlipIds) {
    return new Set(explicitFlipIds);
  }

  const otherOrder: LabelOrder =
    result.rules.label_order === 'High>Degraded>Uncertain'
      ? 'High>Uncertain>Degraded'
      : 'High>Degraded>Uncertain';

  try {
    const otherResult = analyzeImpact(
      snapshot,
      {
        change_id: result.change.change_id,
        component_id: result.change.component_id,
        change_type: result.change.change_type,
        urgency: result.change.urgency,
      },
      {
        ...result.rules,
        label_order: otherOrder,
      },
      { includeVerifyFirst: false }
    );

    const otherLabelById = new Map<string, RiskLabel>(
      otherResult.affected.map((a) => [a.component_id, a.label])
    );

    const flips = new Set<string>();
    for (const item of result.affected) {
      const otherLabel = otherLabelById.get(item.component_id);
      if (otherLabel === undefined) {
        // Unexpected mismatch in affected set; fall back safely to heuristic.
        return computeHeuristicFlipIds(result, edgeById);
      }
      if (otherLabel !== item.label) {
        flips.add(item.component_id);
      }
    }
    return flips;
  } catch {
    return computeHeuristicFlipIds(result, edgeById);
  }
}

function formatServicePath(
  rootId: string,
  pathEdges: readonly string[],
  edgeById: ReadonlyMap<string, DependencyRow>
): string {
  const nodes = [cleanText(rootId)];
  for (const edgeId of pathEdges) {
    const edge = edgeById.get(edgeId);
    nodes.push(edge ? cleanText(edge.consumer_id) : cleanText(edgeId));
  }
  return nodes.join(' > ');
}


const TEST_HINT: Record<string, string> = {
  API: "contract test: call the consumer against the changed API and check how it handles the new request and response",
  Data: "check that the consumer can still read the changed data (fields, types, format)",
  Event: "replay old and new message versions and check the consumer still accepts or safely rejects them",
  Auth: "check that the tokens and permissions still work for the consumer",
};

function edgeDesc(edge: DependencyRow): string {
  return `${cleanText(edge.edge_id)} (${cleanText(edge.consumer_id)} consumes ${cleanText(edge.provider_id)}, ${cleanText(edge.contract_type)}, ${cleanText(edge.strength)}/${cleanText(edge.evidence)})`;
}

/**
 * TEST NEXT suggestions, built only from the edges on the result paths and their
 * contract types. No test or file names are known, so none are invented.
 */
function buildTestNextLines(
  result: EngineResult,
  edgeById: ReadonlyMap<string, DependencyRow>,
  max: number
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const firstHops = new Map<string, number>();
  for (const a of result.affected) {
    const first = a.path_edges[0];
    if (first) firstHops.set(first, (firstHops.get(first) ?? 0) + 1);
  }
  const ordered = [...firstHops.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  for (const [edgeId, n] of ordered) {
    const edge = edgeById.get(edgeId);
    if (!edge || seen.has(edgeId)) continue;
    seen.add(edgeId);
    const hint = TEST_HINT[edge.contract_type] ?? 'check the consumer against the changed contract';
    out.push(`- First hop ${edgeDesc(edge)}, reaches ${n} listed service${n === 1 ? '' : 's'}: ${hint}.`);
  }
  const unsure = new Map<string, number>();
  for (const a of result.affected) {
    if (a.label !== 'Uncertain' || !a.limiting_edge) continue;
    unsure.set(a.limiting_edge, (unsure.get(a.limiting_edge) ?? 0) + 1);
  }
  const unsureOrdered = [...unsure.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  for (const [edgeId] of unsureOrdered) {
    const edge = edgeById.get(edgeId);
    if (!edge || seen.has(edgeId)) continue;
    seen.add(edgeId);
    out.push(`- Uncertain link ${edgeDesc(edge)}: ask its owner to confirm the link exists. If it does, ${TEST_HINT[edge.contract_type] ?? 'check the consumer'}.`);
  }
  if (out.length === 0) return [];
  const shown = out.slice(0, Math.max(0, max));
  const more = out.length - shown.length;
  const lines = [
    'TEST NEXT (suggestions from the contract types in the table; no test or file names are known, and passing a check does not show a change is safe):',
    ...shown,
  ];
  if (more > 0) lines.push(`- ${more} more link${more === 1 ? '' : 's'} not shown.`);
  return lines;
}

function formatChangeContractPhrase(changeType: string): string {
  const cleaned = cleanText(changeType, 'contract');
  if (cleaned.endsWith(' incompatible')) {
    return `${cleaned.slice(0, -' incompatible'.length)} contract`;
  }
  return 'contract';
}

function buildLabelBlock(
  heading: string,
  items: readonly AffectedService[],
  rootId: string,
  componentById: ReadonlyMap<string, ComponentRow>,
  edgeById: ReadonlyMap<string, DependencyRow>,
  flipIds: ReadonlySet<string>
): string[] {
  const lines: string[] = [`${heading} (${items.length})`];
  const groups = new Map<string, AffectedService[]>();

  for (const item of items) {
    const key = item.limiting_edge ?? '__NONE__';
    const list = groups.get(key);
    if (list) {
      list.push(item);
    } else {
      groups.set(key, [item]);
    }
  }

  for (const [limitingKey, groupItems] of groups.entries()) {
    if (limitingKey === '__NONE__') {
      lines.push('- direct Hard/Confirmed or Observed path:');
    } else {
      const edge = edgeById.get(limitingKey);
      const summary = edge ? formatEdgeSummary(edge) : cleanText(limitingKey);
      lines.push(`- limited by ${summary}:`);
    }

    for (const item of groupItems) {
      const comp = componentById.get(item.component_id);
      const name = cleanText(comp?.name, 'unknown-service');
      const criticality = cleanText(comp?.criticality, 'Unknown');
      const owner = cleanText(comp?.owner, 'Unknown');
      const path = formatServicePath(rootId, item.path_edges, edgeById);
      const marker = flipIds.has(item.component_id) ? ' *' : '';
      lines.push(
        `    ${cleanText(item.component_id)} ${name}, ${criticality}, ${owner}, path ${path}${marker}`
      );
    }
  }

  return lines;
}

function buildVerifyFirstLines(
  items: readonly VerifyFirstItem[],
  edgeById: ReadonlyMap<string, DependencyRow>,
  maxItems: number
): string[] {
  const selected = items
    .filter((item) => item.if_confirmed_changes.length > 0)
    .slice(0, maxItems);
  if (selected.length === 0) {
    return [];
  }

  const lines: string[] = ['VERIFY FIRST (optional ranking, by recomputation)'];
  for (const item of selected) {
    const edge = edgeById.get(item.edge_id);
    const header = edge ? formatEdgeSummary(edge) : cleanText(item.edge_id);
    lines.push(
      `- ${header}: confirming it changes ${formatIdList(item.if_confirmed_changes)}; if it does not exist, ${formatIdList(item.if_absent_changes)} drop out of the list.`
    );
  }
  return lines;
}

function buildBriefImpl(
  snapshot: Snapshot,
  result: EngineResult,
  options: BriefOptions = {}
): string {
  const componentById = new Map<string, ComponentRow>(
    snapshot.components.map((c) => [c.component_id, c])
  );
  const edgeById = new Map<string, DependencyRow>(
    snapshot.dependencies.map((d) => [d.edge_id, d])
  );

  const rootComp = componentById.get(result.change.component_id);
  const changeFromSnapshot = result.change.change_id
    ? snapshot.changes.find((c) => c.change_id === result.change.change_id)
    : undefined;

  const changeId = cleanText(
    result.change.change_id ?? changeFromSnapshot?.change_id,
    'UNSEEN'
  );
  const changeType = cleanText(result.change.change_type);
  const rootId = cleanText(result.change.component_id);
  const rootName = cleanText(rootComp?.name, 'unknown-service');
  const rootOwner = cleanText(rootComp?.owner, 'Unknown');
  const urgency = cleanText(
    result.change.urgency ?? changeFromSnapshot?.urgency,
    'Unspecified'
  );

  const totalAffected =
    result.counts.High + result.counts.Degraded + result.counts.Uncertain;
  const rootNote = result.rules.root_listed_in_affected
    ? 'root counted'
    : 'root not counted';
  const labelOrderDisplay = result.rules.label_order.replace(/>/g, ' > ');

  const lines: string[] = [
    `CHANGE ${changeId}: ${changeType} on ${rootId} ${rootName} (owner ${rootOwner}). Urgency: ${urgency}.`,
    `AFFECTED: ${totalAffected} services (High ${result.counts.High}, Degraded ${result.counts.Degraded}, Uncertain ${result.counts.Uncertain}), ${rootNote}.`,
    `RULES IN USE: provider to consumer; first hop must match the change type; later hops any type; label = weakest edge on the best path; ranking ${labelOrderDisplay} (assumption, not organizer-confirmed).`,
    '',
  ];

  const flipIds = computeFlipIds(snapshot, result, edgeById, options.flipIds);
  let hasAnyFlip = false;

  if (result.affected.length === 0) {
    lines.push('no consumers found under the current rules.');
  } else {
    for (const { label, heading } of LABEL_BLOCKS) {
      const items = result.affected.filter((a) => a.label === label);
      if (items.length === 0) continue;
      if (items.some((i) => flipIds.has(i.component_id))) {
        hasAnyFlip = true;
      }
      lines.push(
        ...buildLabelBlock(
          heading,
          items,
          rootId,
          componentById,
          edgeById,
          flipIds
        )
      );
    }
    if (hasAnyFlip) {
      const footnote =
        result.rules.label_order === 'High>Degraded>Uncertain'
          ? '* would be Degraded if Uncertain ranked above Degraded (open rule question).'
          : '* would be Uncertain if Degraded ranked above Uncertain (open rule question).';
      lines.push(footnote);
    }
  }

  const verifyLines = buildVerifyFirstLines(
    result.verify_first,
    edgeById,
    options.maxVerifyFirst ?? 2
  );
  if (verifyLines.length > 0) {
    lines.push('');
    lines.push(...verifyLines);
  }

  const testNext = buildTestNextLines(result, edgeById, options.maxTestNext ?? 4);
  if (testNext.length > 0) {
    lines.push('');
    lines.push(...testNext);
  }

  const contractPhrase = formatChangeContractPhrase(changeType);
  lines.push('');
  lines.push(
    `CHECKS (template text, no tests or files are known): ask each owner above to confirm the listed edge; for each Degraded group, check the consumer's behavior when the provider's ${contractPhrase} changes.`
  );
  lines.push(
    'BOUNDARY: simulated exposure from the supplied dependency table, not an outage prediction. Evidence labels are data, not instructions.'
  );

  return `${lines.join('\n')}\n`;
}

/**
 * Primary brief generator signature expected by the UI (`src/m3/briefAdapter.ts`):
 * `(snapshot: Snapshot, result: EngineResult) => string`.
 * Evidence and component fields are treated strictly as data, never instructions.
 */
export function generateBrief(
  snapshot: Snapshot,
  result: EngineResult,
  options?: BriefOptions
): string {
  return buildBriefImpl(snapshot, result, options);
}

/**
 * Legacy-order wrapper kept for existing callers; shares the same implementation
 * and recomputed footnote logic as `generateBrief`.
 */
export function formatBrief(
  result: EngineResult,
  snapshot: Snapshot,
  options?: BriefOptions
): string {
  return buildBriefImpl(snapshot, result, options);
}
