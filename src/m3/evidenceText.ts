import type {
  AffectedService,
  ComponentRow,
  DependencyRow,
  EngineResult,
  Snapshot,
} from '../types.js';

export interface PathEdgeDetail {
  hop: number;
  edge: DependencyRow;
  providerName: string;
  consumerName: string;
  isLimiting: boolean;
}

export interface ServiceEvidenceView {
  service: AffectedService;
  component: ComponentRow | null;
  pathDetails: PathEdgeDetail[];
  limitingEdgeDetail: DependencyRow | null;
  explanation: string;
}

/**
 * Pure helper that builds plain-text evidence details for one affected service
 * strictly from Snapshot + EngineResult. Never invents metadata or recomputes labels.
 */
export function buildServiceEvidence(
  snapshot: Snapshot,
  result: EngineResult,
  componentId: string
): ServiceEvidenceView | null {
  const service = result.affected.find((a) => a.component_id === componentId);
  if (!service) return null;

  const compMap = new Map<string, ComponentRow>(
    snapshot.components.map((c) => [c.component_id, c])
  );
  const edgeMap = new Map<string, DependencyRow>(
    snapshot.dependencies.map((d) => [d.edge_id, d])
  );

  const component = compMap.get(componentId) ?? null;
  const pathDetails: PathEdgeDetail[] = [];

  service.path_edges.forEach((eid, idx) => {
    const edge = edgeMap.get(eid);
    if (!edge) return;
    pathDetails.push({
      hop: idx + 1,
      edge,
      providerName: compMap.get(edge.provider_id)?.name ?? edge.provider_id,
      consumerName: compMap.get(edge.consumer_id)?.name ?? edge.consumer_id,
      isLimiting: service.limiting_edge === edge.edge_id,
    });
  });

  const limitingEdgeDetail = service.limiting_edge
    ? (edgeMap.get(service.limiting_edge) ?? null)
    : null;

  let explanation: string;
  if (service.hops === 0) {
    explanation =
      `${service.component_id} is the changed root service (marked Will break under rule R5 ` +
      `because "include changed root" is enabled).`;
  } else if (service.label === 'High') {
    explanation =
      `Reached in ${service.hops} ${service.hops === 1 ? 'hop' : 'hops'} from ` +
      `${result.change.component_id}. Every edge on its strongest path is Hard with Confirmed or ` +
      `Observed evidence, so there is no weaker limiting edge.`;
  } else if (limitingEdgeDetail) {
    explanation =
      `Reached in ${service.hops} ${service.hops === 1 ? 'hop' : 'hops'} from ` +
      `${result.change.component_id}. Labeled ${service.label} because edge ${limitingEdgeDetail.edge_id} ` +
      `(${limitingEdgeDetail.provider_id} → ${limitingEdgeDetail.consumer_id}, ` +
      `${limitingEdgeDetail.contract_type}, ${limitingEdgeDetail.strength} strength, ` +
      `${limitingEdgeDetail.evidence} evidence) is the weakest link on its strongest path ` +
      `under label ordering ${result.rules.label_order}.`;
  } else {
    explanation =
      `Reached in ${service.hops} ${service.hops === 1 ? 'hop' : 'hops'} from ` +
      `${result.change.component_id} with engine label ${service.label}.`;
  }

  return {
    service,
    component,
    pathDetails,
    limitingEdgeDetail,
    explanation,
  };
}
