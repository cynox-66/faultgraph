import type {
  AffectedService,
  ComponentRow,
  DependencyRow,
  EngineResult,
  RiskLabel,
  Snapshot,
} from '../types.js';

export interface GraphNodeData {
  id: string;
  label: string;
  name: string;
  role: 'root' | 'affected';
  riskLabel: RiskLabel | 'Root';
  hops: number;
  owner: string;
  criticality: string;
  domain: string;
  limitingEdge: string | null;
  x: number;
  y: number;
}

export interface GraphEdgeData {
  id: string;
  source: string;
  target: string;
  contractType: string;
  strength: string;
  evidence: string;
  isDirectFirstHop: boolean;
  isLimiting: boolean;
  isCycleReturn: boolean;
  targetRisk: RiskLabel | 'Root';
}

export interface GraphModel {
  nodes: GraphNodeData[];
  edges: GraphEdgeData[];
  hasCycleEdges: boolean;
}

const RISK_SORT_ORDER: Record<RiskLabel, number> = {
  High: 0,
  Degraded: 1,
  Uncertain: 2,
};

/**
 * Pure visualization model builder for the Dependency Map.
 * Reads ONLY the EngineResult and Snapshot metadata — never recalculates risk labels
 * or performs graph traversal. Deterministic hop-column positioning guarantees
 * cycles never cause layout loops.
 */
export function buildGraphModel(snapshot: Snapshot, result: EngineResult): GraphModel {
  const componentMap = new Map<string, ComponentRow>(
    snapshot.components.map((c) => [c.component_id, c])
  );
  const edgeMap = new Map<string, DependencyRow>(
    snapshot.dependencies.map((d) => [d.edge_id, d])
  );

  const rootId = result.change.component_id;
  const rootComp = componentMap.get(rootId);

  const affectedById = new Map<string, AffectedService>(
    result.affected.map((item) => [item.component_id, item])
  );

  // Group nodes by hop layer (Hop 0 = changed root; Hop 1..N = engine-computed hops).
  const layers = new Map<number, Array<{ id: string; item: AffectedService | null }>>();
  layers.set(0, [{ id: rootId, item: affectedById.get(rootId) ?? null }]);

  for (const item of result.affected) {
    if (item.component_id === rootId) continue;
    const list = layers.get(item.hops) ?? [];
    list.push({ id: item.component_id, item });
    layers.set(item.hops, list);
  }

  const colSpacing = 215;
  const rowSpacing = 76;
  const nodes: GraphNodeData[] = [];
  const displayedNodeIds = new Set<string>();
  const hopByNode = new Map<string, number>();

  // Domain-band layout: every domain owns a contiguous band of rows across all
  // hop columns, so dashed domain containers never overlap. Rows are assigned
  // domain-by-domain (alphabetical), nodes within a domain ordered by hops,
  // risk, then id. x stays the hop column; y is the node's global band row.
  const bandGapRows = 1.5;
  const allEntries: Array<{ id: string; item: AffectedService | null; hop: number }> = [];
  for (const hop of [...layers.keys()].sort((a, b) => a - b)) {
    for (const entry of layers.get(hop)!) allEntries.push({ ...entry, hop });
  }
  const domainNames = [...new Set(allEntries.filter((e) => e.hop > 0).map((e) => componentMap.get(e.id)?.domain ?? 'Other'))];
  const minHopByDomain = new Map<string, number>();
  for (const e of allEntries) {
    if (e.hop === 0) continue;
    const d = componentMap.get(e.id)?.domain ?? 'Other';
    const cur = minHopByDomain.get(d);
    if (cur === undefined || e.hop < cur) minHopByDomain.set(d, e.hop);
  }
  // Bands closest to the change come first, so the root's direct neighbours
  // sit on the root's own row instead of a distant band.
  const domains = domainNames.sort((a, b) => {
    const hopDiff = (minHopByDomain.get(a) ?? 0) - (minHopByDomain.get(b) ?? 0);
    return hopDiff !== 0 ? hopDiff : a < b ? -1 : 1;
  });

  // Within a band, nodes in the same hop column stack on consecutive rows;
  // nodes in different hops sit side by side. Band height = tallest hop column.
  const rowByNode = new Map<string, number>();
  let bandStart = 0;
  for (const domain of domains) {
    const members = allEntries.filter((e) => e.hop > 0 && (componentMap.get(e.id)?.domain ?? 'Other') === domain);
    const byHop = new Map<number, typeof members>();
    for (const m of members) {
      const list = byHop.get(m.hop) ?? [];
      list.push(m);
      byHop.set(m.hop, list);
    }
    let bandRows = 0;
    for (const hopMembers of byHop.values()) {
      hopMembers.sort((a, b) => {
        if (a.item && b.item) {
          const riskDiff = RISK_SORT_ORDER[a.item.label] - RISK_SORT_ORDER[b.item.label];
          if (riskDiff !== 0) return riskDiff;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      hopMembers.forEach((m, idx) => rowByNode.set(m.id, bandStart + idx));
      bandRows = Math.max(bandRows, hopMembers.length);
    }
    bandStart += bandRows + bandGapRows;
  }
  // Rows start at the root's row (y = 0) and flow downward; no vertical
  // centering, so hop-1 nodes sit beside the root.

  for (const entry of allEntries) {
    const hop = entry.hop;
    const comp = componentMap.get(entry.id);
    const isRoot = entry.id === rootId;
    displayedNodeIds.add(entry.id);
    hopByNode.set(entry.id, hop);
    const rowIdx = isRoot ? null : rowByNode.get(entry.id)!;

    nodes.push({
      id: entry.id,
      label: comp ? `${entry.id}\n${comp.name}` : entry.id,
      name: comp?.name ?? entry.id,
      role: isRoot ? 'root' : 'affected',
      riskLabel: isRoot ? 'Root' : (entry.item?.label ?? 'Uncertain'),
      hops: hop,
      owner: comp?.owner ?? '',
      criticality: comp?.criticality ?? '',
      domain: comp?.domain ?? 'Other',
      limitingEdge: entry.item?.limiting_edge ?? null,
      x: hop * colSpacing,
      y: isRoot ? 0 : rowIdx! * rowSpacing,
    });
  }

  // Collect all limiting edges and path edges directly from EngineResult.
  const limitingEdgeIds = new Set<string>();
  const pathEdgeIds = new Set<string>();
  for (const item of result.affected) {
    if (item.limiting_edge) limitingEdgeIds.add(item.limiting_edge);
    for (const eid of item.path_edges) {
      pathEdgeIds.add(eid);
    }
  }

  const edges: GraphEdgeData[] = [];
  const includedEdgeIds = new Set<string>();

  for (const eid of [...pathEdgeIds].sort()) {
    const dep = edgeMap.get(eid);
    if (!dep) continue;
    if (!displayedNodeIds.has(dep.provider_id) || !displayedNodeIds.has(dep.consumer_id)) {
      continue;
    }
    includedEdgeIds.add(eid);
    edges.push({
      id: dep.edge_id,
      source: dep.provider_id,
      target: dep.consumer_id,
      contractType: dep.contract_type,
      strength: dep.strength,
      evidence: dep.evidence,
      isDirectFirstHop: dep.provider_id === rootId,
      isLimiting: limitingEdgeIds.has(dep.edge_id),
      isCycleReturn: false,
      targetRisk: dep.consumer_id === rootId ? 'Root' : (affectedById.get(dep.consumer_id)?.label ?? 'Uncertain'),
    });
  }

  // Also include cycle-closing edges between already-displayed nodes (where target hop <= source hop)
  // so real cycles like S042 <-> S047 are visibly annotated without altering layout or labels.
  let hasCycleEdges = false;
  for (const dep of snapshot.dependencies) {
    if (includedEdgeIds.has(dep.edge_id)) continue;
    if (!displayedNodeIds.has(dep.provider_id) || !displayedNodeIds.has(dep.consumer_id)) {
      continue;
    }
    const srcHop = hopByNode.get(dep.provider_id) ?? 0;
    const tgtHop = hopByNode.get(dep.consumer_id) ?? 0;
    if (tgtHop <= srcHop && dep.provider_id !== rootId) {
      hasCycleEdges = true;
      includedEdgeIds.add(dep.edge_id);
      edges.push({
        id: dep.edge_id,
        source: dep.provider_id,
        target: dep.consumer_id,
        contractType: dep.contract_type,
        strength: dep.strength,
        evidence: dep.evidence,
        isDirectFirstHop: false,
        isLimiting: false,
        isCycleReturn: true,
        targetRisk: dep.consumer_id === rootId ? 'Root' : (affectedById.get(dep.consumer_id)?.label ?? 'Uncertain'),
      });
    }
  }

  // Ensure root component is always included even when affected is empty.
  if (nodes.length === 0 && rootComp) {
    nodes.push({
      id: rootComp.component_id,
      label: `${rootComp.component_id}\n${rootComp.name}`,
      name: rootComp.name,
      role: 'root',
      riskLabel: 'Root',
      hops: 0,
      owner: rootComp.owner,
      criticality: rootComp.criticality,
      domain: rootComp.domain,
      limitingEdge: null,
      x: 0,
      y: 0,
    });
  }

  return { nodes, edges, hasCycleEdges };
}
