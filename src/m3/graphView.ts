import cytoscape, { type Core, type ElementDefinition } from 'cytoscape';
import type { EngineResult } from '../types.js';
import type { GraphModel } from './graphModel.js';

export interface GraphViewCallbacks {
  onSelectService: (componentId: string | null) => void;
  onSelectEdge: (edgeId: string | null) => void;
}

const DOMAIN_COLORS: Record<string, string> = {
  Analytics: '#34d399',
  Billing: '#60a5fa',
  Commerce: '#d5ff40',
  Fulfillment: '#fb923c',
  Identity: '#f87171',
  Platform: '#a78bfa',
};

function domainColor(domain: string): string {
  if (DOMAIN_COLORS[domain]) return DOMAIN_COLORS[domain];
  let h = 0;
  for (let i = 0; i < domain.length; i++) h = (h * 31 + domain.charCodeAt(i)) % 360;
  return `hsl(${h}, 70%, 62%)`;
}

function dotSvg(color: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle cx="5" cy="5" r="4" fill="${color}"/></svg>`
  )}`;
}

export class DependencyGraphView {
  private cy: Core | null = null;
  private mini: Core | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private readonly container: HTMLElement;
  private readonly minimapEl: HTMLElement | null = null;
  private readonly callbacks: GraphViewCallbacks;
  private lastGraphKey = '';
  private zoomLabel: HTMLElement | null = null;

  constructor(container: HTMLElement, callbacks: GraphViewCallbacks, minimapEl?: HTMLElement | null) {
    this.container = container;
    if (minimapEl) this.minimapEl = minimapEl;
    this.callbacks = callbacks;

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.cy) return;
        this.cy.resize();
      });
      this.resizeObserver.observe(this.container);
    }
  }

  render(
    graph: GraphModel | null,
    result: EngineResult | null,
    selectedServiceId: string | null,
    selectedEdgeId: string | null
  ): void {
    if (!graph || !result) {
      this.destroy();
      return;
    }

    const graphKey = JSON.stringify({
      root: result.change.component_id,
      type: result.change.change_type,
      rules: result.rules,
      nodes: graph.nodes.map((n) => [n.id, n.riskLabel, n.hops, n.domain]),
      edges: graph.edges.map((e) => [e.id, e.isLimiting, e.isCycleReturn]),
    });

    const rebuilt = !this.cy || graphKey !== this.lastGraphKey;
    if (rebuilt) {
      this.lastGraphKey = graphKey;
      this.mountGraph(graph, result);
    }

    this.applyHighlight(result, selectedServiceId, selectedEdgeId);

    if (rebuilt) {
      this.focusRoot();
    } else if (selectedServiceId) {
      this.ensureVisible(selectedServiceId);
    }
  }

  // Readable default framing: the focus neighbourhood - root, its direct
  // (hop-1) neighbours and the selected node - fitted into view at up to
  // 100% zoom, anchored slightly left so downstream context shows on the
  // right. Fit remains the full-overview button; the minimap shows the rest.
  focusRoot(): void {
    if (!this.cy) return;
    const root = this.cy.nodes('node.risk-root').first();
    if (!root || root.length === 0) {
      this.cy.zoom(0.9);
      this.updateZoomLabel();
      return;
    }
    const hood = root
      .union(this.cy.nodes('node.hop-direct'))
      .union(this.cy.nodes('node.selected-target'));
    const bb = hood.boundingBox({ includeLabels: false, includeOverlays: false });
    const w = this.cy.width();
    const h = this.cy.height();
    // Narrow screens scroll an oversized canvas sideways: fit the
    // neighbourhood to the visible window, not the full canvas width.
    const stage = this.container.parentElement;
    const scrolling = !!stage && stage.scrollWidth > stage.clientWidth + 1;
    const availW = scrolling ? stage.clientWidth : w;
    const availH = scrolling ? stage.clientHeight : h;
    const pad = 70;
    let z = Math.min(availW / (bb.w + pad * 2), availH / (bb.h + pad * 2));
    z = Math.max(0.5, Math.min(1, z));
    this.cy.zoom(z);
    const cx = bb.x1 + bb.w / 2;
    if (scrolling) {
      this.cy.pan({ x: 24 - bb.x1 * z, y: 28 - bb.y1 * z });
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    } else {
      this.cy.pan({ x: w * 0.42 - cx * z, y: 64 - bb.y1 * z });
    }
    this.updateZoomLabel();
  }

  // Pan (never zooms out further) until the node sits inside the viewport.
  private ensureVisible(id: string): void {
    if (!this.cy) return;
    const n = this.cy.getElementById(id);
    if (!n || n.length === 0) return;
    if (this.cy.zoom() < 0.7) this.cy.zoom(0.85);
    const w = this.cy.width();
    const h = this.cy.height();
    const rp = n.renderedPosition();
    const margin = 70;
    let dx = 0;
    let dy = 0;
    if (rp.x < margin) dx = margin - rp.x;
    else if (rp.x > w - margin) dx = w - margin - rp.x;
    if (rp.y < margin) dy = margin - rp.y;
    else if (rp.y > h - margin) dy = h - margin - rp.y;
    if (dx !== 0 || dy !== 0) this.cy.panBy({ x: dx, y: dy });
    const stage = this.container.parentElement;
    if (stage && (stage.scrollWidth > stage.clientWidth + 1 || stage.scrollHeight > stage.clientHeight + 1)) {
      const rp2 = n.renderedPosition();
      const sx = rp2.x - stage.scrollLeft;
      const sy = rp2.y - stage.scrollTop;
      if (sx < margin) stage.scrollLeft = Math.max(0, rp2.x - margin);
      else if (sx > stage.clientWidth - margin) stage.scrollLeft = rp2.x - stage.clientWidth + margin;
      if (sy < margin) stage.scrollTop = Math.max(0, rp2.y - margin);
      else if (sy > stage.clientHeight - margin) stage.scrollTop = rp2.y - stage.clientHeight + margin;
    }
    this.updateZoomLabel();
  }

  private mountGraph(graph: GraphModel, result: EngineResult): void {
    this.destroy();

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const transitionMs = prefersReducedMotion ? 0 : 150;

    // Domain group containers (cytoscape compound parents). Root stays ungrouped.
    const domainCounts = new Map<string, number>();
    for (const n of graph.nodes) {
      if (n.role === 'root') continue;
      domainCounts.set(n.domain, (domainCounts.get(n.domain) ?? 0) + 1);
    }
    const groupElements: ElementDefinition[] = [...domainCounts.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([domain, count]) => ({
        data: {
          id: `grp:${domain}`,
          label: `${domain} · ${count} service${count === 1 ? '' : 's'}`,
          domainColor: domainColor(domain),
        },
        classes: 'domain-group',
      }));

    const elements: ElementDefinition[] = [
      ...groupElements,
      ...graph.nodes.map((n) => ({
        data: {
          id: n.id,
          label: n.label,
          riskLabel: n.riskLabel,
          hops: n.hops,
          parent: n.role === 'root' ? undefined : `grp:${n.domain}`,
        },
        position: { x: n.x, y: n.y },
        classes: [
          `risk-${n.riskLabel.toLowerCase()}`,
          n.hops === 1 ? 'hop-direct' : n.hops > 1 ? 'hop-indirect' : 'hop-root',
        ].join(' '),
      })),
      ...graph.edges.map((e) => ({
        data: {
          id: e.id,
          source: e.source,
          target: e.target,
          label: e.id,
          contractType: e.contractType,
          strength: e.strength,
          evidence: e.evidence,
        },
        classes: [
          e.isDirectFirstHop ? 'edge-direct' : 'edge-indirect',
          e.isLimiting ? 'edge-limiting' : '',
          e.isCycleReturn ? 'edge-cycle' : '',
          `edge-risk-${e.targetRisk.toLowerCase()}`,
        ]
          .filter(Boolean)
          .join(' '),
      })),
    ];

    this.cy = cytoscape({
      container: this.container,
      elements,
      layout: {
        name: 'preset',
        fit: false,
      },
      minZoom: 0.25,
      maxZoom: 2.5,
      style: [
        {
          selector: 'node',
          style: {
            'shape': 'round-rectangle',
            'width': 168,
            'height': 54,
            'background-color': '#14161a',
            'background-width': 9,
            'background-height': 9,
            'background-repeat': 'no-repeat',
            'background-position-x': '92%',
            'background-position-y': '50%',
            'background-clip': 'none',
            'label': 'data(label)',
            'text-wrap': 'wrap',
            'text-max-width': '138px',
            'text-valign': 'center',
            'text-halign': 'center',
            'font-family': 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
            'font-size': 12,
            'font-weight': 600,
            'line-height': 1.25,
            'border-width': 1.5,
            'padding': '6px',
            'transition-property': 'opacity, border-width',
            'transition-duration': transitionMs,
          },
        },
        {
          selector: 'node.risk-root',
          style: {
            'background-image': 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%2210%22%20height%3D%2210%22%3E%3Ccircle%20cx%3D%225%22%20cy%3D%225%22%20r%3D%224%22%20fill%3D%22%23f4f5ef%22/%3E%3C/svg%3E',
            'background-color': '#f4f5ef',
            'border-color': '#f4f5ef',
            'border-width': 2.5,
            'color': '#0a0a0a',
          },
        },
        {
          selector: 'node.risk-high',
          style: {
            'background-image': 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%2210%22%20height%3D%2210%22%3E%3Ccircle%20cx%3D%225%22%20cy%3D%225%22%20r%3D%224%22%20fill%3D%22%23f87171%22/%3E%3C/svg%3E',
            'background-color': '#3a1518',
            'border-color': '#f87171',
            'color': '#f4f5ef',
          },
        },
        {
          selector: 'node.risk-degraded',
          style: {
            'background-image': 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%2210%22%20height%3D%2210%22%3E%3Ccircle%20cx%3D%225%22%20cy%3D%225%22%20r%3D%224%22%20fill%3D%22%23fbbf24%22/%3E%3C/svg%3E',
            'background-color': '#3a2a0a',
            'border-color': '#fbbf24',
            'color': '#f4f5ef',
          },
        },
        {
          selector: 'node.risk-uncertain',
          style: {
            'background-image': 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%2210%22%20height%3D%2210%22%3E%3Ccircle%20cx%3D%225%22%20cy%3D%225%22%20r%3D%224%22%20fill%3D%22%23a78bfa%22/%3E%3C/svg%3E',
            'background-color': '#231d4a',
            'border-color': '#818cf8',
            'border-style': 'dashed',
            'color': '#f4f5ef',
          },
        },
        {
          selector: 'node.hop-direct',
          style: {
            'border-width': 2.5,
          },
        },
        {
          selector: 'node.domain-group',
          style: {
            'shape': 'round-rectangle',
            'background-color': 'data(domainColor)',
            'background-opacity': 0.05,
            'border-width': 1.5,
            'border-style': 'dashed',
            'border-color': 'data(domainColor)',
            'border-opacity': 0.55,
            'label': 'data(label)',
            'text-valign': 'top',
            'text-halign': 'left',
            'text-margin-x': 14,
            'text-margin-y': 8,
            'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
            'font-size': 11,
            'font-weight': 600,
            'color': 'data(domainColor)',
            'text-wrap': 'none',
            'text-max-width': '1000px',
            'padding': '34px',
            'events': 'no',
          } as never,
        },
        {
          selector: 'edge',
          style: {
            'curve-style': 'bezier',
            'target-arrow-shape': 'triangle',
            'arrow-scale': 0.9,
            'line-color': '#8a8d80',
            'target-arrow-color': '#8a8d80',
            'width': 1.8,
            'label': 'data(label)',
            'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
            'font-size': 9.5,
            'color': '#dcded3',
            'text-background-color': '#141414',
            'text-background-opacity': 0.9,
            'text-background-padding': '2px',
            'text-rotation': 'none',
            'transition-property': 'opacity, width, line-color',
            'transition-duration': transitionMs,
          },
        },
        {
          selector: 'edge.edge-direct',
          style: {
            'width': 3,
            'line-color': '#c8cabf',
            'target-arrow-color': '#c8cabf',
          },
        },
        {
          selector: 'edge.edge-limiting',
          style: {
            'line-color': '#b0b3a6',
            'target-arrow-color': '#b0b3a6',
          },
        },
        {
          selector: 'edge.edge-risk-high',
          style: { 'line-color': '#f87171', 'target-arrow-color': '#f87171' },
        },
        {
          selector: 'edge.edge-risk-degraded',
          style: { 'line-color': '#fbbf24', 'target-arrow-color': '#fbbf24' },
        },
        {
          selector: 'edge.edge-risk-uncertain',
          style: { 'line-color': '#a78bfa', 'target-arrow-color': '#a78bfa' },
        },
        {
          selector: 'edge.edge-cycle',
          style: {
            'line-style': 'dashed',
            'line-color': '#8a8d80',
            'target-arrow-color': '#8a8d80',
            'curve-style': 'unbundled-bezier',
            'control-point-distances': [50],
            'control-point-weights': [0.5],
          },
        },
        {
          selector: '.dimmed',
          style: {
            'opacity': 0.2,
          },
        },
        {
          // Group containers dim without cascading: parent `opacity` would
          // multiply into every child, darkening highlighted path nodes too.
          // Dim the container's own paint only; children carry their own classes.
          selector: 'node.domain-group.dimmed',
          style: {
            'opacity': 1,
            'background-opacity': 0.015,
            'border-opacity': 0.18,
            'text-opacity': 0.25,
          },
        },
        {
          selector: 'node.highlighted',
          style: {
            'border-width': 3,
            'opacity': 1,
          },
        },
        {
          selector: 'node.selected-target',
          style: {
            'border-width': 3.5,
            'outline-width': 3,
            'outline-color': '#d5ff40',
            'outline-offset': 2,
            'opacity': 1,
          },
        },
        {
          selector: 'edge.highlighted',
          style: {
            'line-color': '#d5ff40',
            'target-arrow-color': '#d5ff40',
            'width': 3.2,
            'color': '#e4ff7a',
            'opacity': 1,
          },
        },
        {
          selector: 'edge.selected-edge',
          style: {
            'line-color': '#f4f5ef',
            'target-arrow-color': '#f4f5ef',
            'width': 3.6,
            'color': '#f4f5ef',
            'opacity': 1,
          },
        },
      ],
    });

    if (typeof location !== 'undefined' && (location.hostname === '127.0.0.1' || location.hostname === 'localhost')) {
      (window as unknown as { __cy?: Core }).__cy = this.cy;
    }
    this.cy.on('zoom', () => this.updateZoomLabel());
    this.updateZoomLabel();
    this.mountMinimap(elements);

    this.cy.on('tap', 'node', (evt) => {
      const id = evt.target.id();
      if (id === result.change.component_id && !result.rules.root_listed_in_affected) {
        this.callbacks.onSelectService(null);
      } else {
        this.callbacks.onSelectService(id);
      }
    });

    this.cy.on('tap', 'edge', (evt) => {
      this.callbacks.onSelectEdge(evt.target.id());
    });

    this.cy.on('tap', (evt) => {
      if (evt.target === this.cy) {
        this.callbacks.onSelectService(null);
      }
    });
  }

  private applyHighlight(
    result: EngineResult,
    selectedServiceId: string | null,
    selectedEdgeId: string | null
  ): void {
    if (!this.cy) return;

    this.cy.elements().removeClass('dimmed highlighted selected-target selected-edge');

    if (selectedEdgeId) {
      const edge = this.cy.getElementById(selectedEdgeId);
      if (edge.length > 0) {
        this.cy.elements().addClass('dimmed');
        edge.removeClass('dimmed').addClass('selected-edge');
        edge.connectedNodes().removeClass('dimmed').addClass('highlighted');
      }
      return;
    }

    if (selectedServiceId) {
      const item = result.affected.find((a) => a.component_id === selectedServiceId);
      if (!item) return;

      this.cy.elements().addClass('dimmed');

      const rootNode = this.cy.getElementById(result.change.component_id);
      rootNode.removeClass('dimmed').addClass('highlighted');

      const targetNode = this.cy.getElementById(selectedServiceId);
      targetNode.removeClass('dimmed').addClass('selected-target');

      for (const edgeId of item.path_edges) {
        const edge = this.cy.getElementById(edgeId);
        if (edge.length > 0) {
          edge.removeClass('dimmed').addClass('highlighted');
          edge.connectedNodes().removeClass('dimmed').addClass('highlighted');
        }
      }
    }
  }

  bindZoomLabel(el: HTMLElement | null): void {
    this.zoomLabel = el;
    this.updateZoomLabel();
  }

  private updateZoomLabel(): void {
    if (!this.zoomLabel) return;
    if (!this.cy) {
      this.zoomLabel.textContent = '';
      return;
    }
    this.zoomLabel.textContent = `${Math.round(this.cy.zoom() * 100)}%`;
  }

  private mountMinimap(elements: ElementDefinition[]): void {
    if (this.mini) {
      this.mini.destroy();
      this.mini = null;
    }
    if (!this.minimapEl) return;
    this.mini = cytoscape({
      container: this.minimapEl,
      elements: JSON.parse(JSON.stringify(elements)),
      layout: { name: 'preset', fit: true, padding: 8 },
      userZoomingEnabled: false,
      userPanningEnabled: false,
      boxSelectionEnabled: false,
      autoungrabify: true,
      autounselectify: true,
      style: [
        {
          selector: 'node',
          style: {
            'width': 14,
            'height': 9,
            'shape': 'round-rectangle',
            'background-color': '#3c4038',
            'label': '',
            'events': 'no',
          } as never,
        },
        { selector: 'node.risk-root', style: { 'background-color': '#f4f5ef' } },
        { selector: 'node.risk-high', style: { 'background-color': '#f87171' } },
        { selector: 'node.risk-degraded', style: { 'background-color': '#fbbf24' } },
        { selector: 'node.risk-uncertain', style: { 'background-color': '#a78bfa' } },
        {
          selector: 'node.domain-group',
          style: {
            'background-opacity': 0.03,
            'background-color': 'data(domainColor)',
            'border-width': 1,
            'border-style': 'dashed',
            'border-color': 'data(domainColor)',
            'border-opacity': 0.4,
            'label': '',
          },
        },
        {
          selector: 'edge',
          style: { 'width': 1, 'line-color': '#565a4e', 'label': '', 'curve-style': 'straight', 'events': 'no' } as never,
        },
      ],
    });
  }

  zoomIn(): void {
    if (!this.cy) return;
    this.cy.zoom({
      level: Math.min(this.cy.maxZoom(), this.cy.zoom() * 1.25),
      renderedPosition: {
        x: this.container.clientWidth / 2,
        y: this.container.clientHeight / 2,
      },
    });
  }

  zoomOut(): void {
    if (!this.cy) return;
    this.cy.zoom({
      level: Math.max(this.cy.minZoom(), this.cy.zoom() / 1.25),
      renderedPosition: {
        x: this.container.clientWidth / 2,
        y: this.container.clientHeight / 2,
      },
    });
  }

  fit(): void {
    if (!this.cy) return;
    this.cy.fit(undefined, 36);
  }

  destroy(): void {
    if (this.cy) {
      this.cy.destroy();
      this.cy = null;
    }
    if (this.mini) {
      this.mini.destroy();
      this.mini = null;
    }
    this.lastGraphKey = '';
  }
}
