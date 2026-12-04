import cytoscape, { type Core, type ElementDefinition } from 'cytoscape';
import sampleCodeGraphData from '../../fixtures/code/sample.codegraph.json' with { type: 'json' };
import {
  createBuiltInCodeSession,
  createServerCodeSession,
  formatCodeExportText,
  hasIncompleteScanNotice,
  type CodeMapSession,
} from '../core/mapSession.js';
import {
  CODE_DISCLAIMER_LINE,
  CODE_NOT_FOLLOWED_LINE,
  codeReachBrief,
  countUnresolvedByClass,
  cycles,
  hubs,
  importedBy,
  imports,
  isScanCoverageComplete,
  looksLikeTestPath,
  reviewList,
} from '../code/analyze.js';
import type { CodeGraph, CodeGraphEdge, UnresolvedClass } from '../code/types.js';
import { compareLex } from '../code/validate.js';
import {
  buildCodeFocusGraph,
  filterCodeFiles,
  type CodeFocusGraph,
} from './codeGraphModel.js';
import { clearAndAppend, el } from './dom.js';
import { attachFullscreenToggle } from './fullscreen.js';
import { CodeScanPanel } from './scanPanel.js';
import { requestShare, type CapabilitiesResult } from './serverClient.js';

export type CodeLeftTab = 'files' | 'overview' | 'unresolved';

export interface CodeModeHostCallbacks {
  onCopyText: (
    text: string,
    button: HTMLButtonElement,
    restoreLabel: string,
    description: string
  ) => Promise<void>;
  onAnnounce: (message: string) => void;
  onSessionChanged: () => void;
  onTriggerLoadFile: () => void;
  onShowError: (headline: string, lines: string[]) => void;
  onClearError: () => void;
  onDownloadText: (fileName: string, content: string, mimeType: string) => void;
}

const BUILT_IN_CODE_GRAPH = sampleCodeGraphData as unknown as CodeGraph;

const UNRESOLVED_CLASS_ORDER: UnresolvedClass[] = [
  'relative',
  'bare-declared',
  'bare-undeclared',
  'workspace-package',
  'computed-dynamic',
  'absolute',
  'outside-root',
];

function describeUnresolvedClass(cls: UnresolvedClass, graph: CodeGraph): string {
  const complete = isScanCoverageComplete(graph);
  const hasNoNodeModules = graph.warnings.some((w) => w.includes('node_modules is not present'));
  switch (cls) {
    case 'relative':
      return complete
        ? 'likely a missing file or broken import'
        : "could not be resolved with this scan's settings";
    case 'bare-declared':
      return hasNoNodeModules
        ? 'declared, not resolved in this scan'
        : 'declared, resolution found no files inside the scan';
    case 'bare-undeclared':
      return 'unknown bare specifier not in root package.json';
    case 'workspace-package':
      return 'workspace package not followed in v1';
    case 'computed-dynamic':
      return 'non-literal dynamic import, not followed';
    case 'absolute':
      return 'absolute path specifier removed';
    case 'outside-root':
      return 'points outside scan root';
  }
}

export class CodebaseModeView {
  readonly rootEl: HTMLElement;
  private session: CodeMapSession;
  private readonly callbacks: CodeModeHostCallbacks;

  private selectedFileId: string | null = null;
  private leftTab: CodeLeftTab = 'files';
  private searchQuery = '';
  private depth = 2;
  private includeImports = true;
  private includeTypeOnly = true;
  private nodeCap = 150;
  private coverageExpanded = false;
  private serverNotices: string[] = [];
  private serverIncomplete = false;
  private readonly scanPanel: CodeScanPanel;

  private cy: Core | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private lastGraphKey = '';

  // Persistent DOM slots
  private readonly disclaimerSlot: HTMLElement;
  private readonly alertsSlot: HTMLElement;
  private readonly coverageSlot: HTMLElement;
  private readonly emptySlot: HTMLElement;
  private readonly workbenchGrid: HTMLElement;
  private readonly leftTabsSlot: HTMLElement;
  private readonly leftSearchSlot: HTMLElement;
  private readonly leftBodySlot: HTMLElement;
  private readonly graphControlsSlot: HTMLElement;
  private readonly graphCapSlot: HTMLElement;
  private readonly graphCanvasEl: HTMLElement;
  private readonly focusGraphStageEl: HTMLElement;
  private readonly focusGraphPaneEl: HTMLElement;
  private readonly inspectorBodySlot: HTMLElement;

  constructor(callbacks: CodeModeHostCallbacks) {
    this.callbacks = callbacks;
    this.session = createBuiltInCodeSession(BUILT_IN_CODE_GRAPH);
    this.selectedFileId = this.pickDefaultFile(this.session.graph);

    this.disclaimerSlot = el('div', { className: 'code-disclaimer-bar' }, [
      el('strong', {}, ['Codebase map: ']),
      CODE_DISCLAIMER_LINE,
    ]);
    this.scanPanel = new CodeScanPanel({
      onTriggerLoadFile: () => this.callbacks.onTriggerLoadFile(),
      onScanStart: () => this.callbacks.onClearError(),
      onScanComplete: (env, spec, shareId, shareExpiresAt) => {
        this.callbacks.onClearError();
        const prevId = this.session.id;
        const label =
          spec.kind === 'github' ? `GitHub: ${spec.label}` : spec.label;
        const nextSession = createServerCodeSession(env.graph, label);
        this.mountSession(nextSession, env.notices, env.incomplete);
        this.scanPanel.setSessionContext({
          scannedAt: env.graph.scanned_at,
          isServerSession: true,
          unchanged: env.graph.graph_id === prevId,
        });
        this.scanPanel.setShareLink(shareId ?? null, shareExpiresAt ?? '');
        this.callbacks.onAnnounce(
          `Loaded codegraph ${env.graph.graph_id}: ${env.graph.stats.files} files, ${env.graph.stats.edges} edges.`
        );
      },
      onScanError: (headline, lines) => this.callbacks.onShowError(headline, lines),
      onAnnounce: (msg) => this.callbacks.onAnnounce(msg),
      onDownloadGraph: () => {
        const serialized = `${JSON.stringify(this.session.graph, null, 2)}\n`;
        this.callbacks.onDownloadText(
          `${this.session.id}.codegraph.json`,
          serialized,
          'application/json;charset=utf-8'
        );
      },
    });
    this.alertsSlot = el('div', { className: 'code-alerts-slot' });
    this.coverageSlot = el('section', {
      className: 'code-coverage-slot',
      attrs: { 'aria-label': 'What this scan understood' },
    });
    this.emptySlot = el('div', { className: 'code-empty-slot' });

    this.leftTabsSlot = el('div', { className: 'code-subtabs-bar' });
    this.leftSearchSlot = el('div', { className: 'code-search-bar' });
    this.leftBodySlot = el('div', { className: 'pane-body' });

    this.graphControlsSlot = el('div', { className: 'code-graph-controls' });
    this.graphCapSlot = el('div', { className: 'code-graph-cap-slot' });
    this.graphCanvasEl = el('div', {
      className: 'graph-canvas',
      id: 'code-focus-graph',
      attrs: { role: 'img', tabindex: '0', 'aria-label': 'Interactive file import focus graph. Focus it, then use arrow keys to pan, plus and minus to zoom, 0 to fit.' },
    });
    this.focusGraphStageEl = el('div', { className: 'graph-stage' }, [this.graphCanvasEl]);

    this.inspectorBodySlot = el('div', { className: 'pane-body' });

    const graphLegend = el('div', { className: 'graph-legend' }, [
      el('span', { className: 'legend-item' }, [
        el('span', { className: 'legend-swatch code-swatch-selected' }),
        'Selected file',
      ]),
      el('span', { className: 'legend-item' }, [
        el('span', { className: 'legend-swatch code-swatch-importer' }),
        'Imported by (left)',
      ]),
      el('span', { className: 'legend-item' }, [
        el('span', { className: 'legend-swatch code-swatch-import' }),
        'Imports (right)',
      ]),
      el('span', { className: 'legend-item' }, ['Direction: importer → imported']),
      el('span', { className: 'legend-item' }, ['Solid = runtime · Dashed = type-only · Dotted = dynamic']),
      el('span', { className: 'legend-item' }, ['[in cycle] label marks cycle members']),
    ]);

    this.workbenchGrid = el('div', { className: 'workbench-grid code-workbench-grid' }, [
      el('section', { className: 'pane', attrs: { 'aria-label': 'Codebase browser' } }, [
        el('div', { className: 'pane-header' }, [el('h2', {}, ['Codebase explorer'])]),
        this.leftTabsSlot,
        this.leftSearchSlot,
        this.leftBodySlot,
      ]),
      this.focusGraphPaneEl = el('section', { className: 'pane graph-pane', attrs: { 'aria-label': 'Focus import graph' } }, [
        el('div', { className: 'pane-header' }, [
          el('h2', {}, ['Focus graph']),
          this.graphControlsSlot,
        ]),
        this.graphCapSlot,
        this.focusGraphStageEl,
        graphLegend,
      ]),
      el('section', {
        className: 'pane pane-evidence',
        attrs: { 'aria-label': 'Selected file details' },
      }, [
        el('div', { className: 'pane-header' }, [el('h2', {}, ['File details & change reach'])]),
        this.inspectorBodySlot,
      ]),
    ]);

    this.rootEl = el(
      'section',
      {
        id: 'codebase-map-panel',
        className: 'code-mode-root',
        attrs: {
          role: 'tabpanel',
          'aria-labelledby': 'tab-codebase-map',
          hidden: 'true',
        },
      },
      [
        this.disclaimerSlot,
        this.buildScanDisclosure(),
        this.alertsSlot,
        this.coverageSlot,
        this.emptySlot,
        this.workbenchGrid,
      ]
    );

    attachFullscreenToggle({
      stage: this.focusGraphStageEl,
      target: this.focusGraphPaneEl,
      label: 'focus graph',
    });

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.cy) return;
        if (this.rootEl.hasAttribute('hidden')) return;
        this.cy.resize();
        this.fitReadable(28);
      });
      this.resizeObserver.observe(this.graphCanvasEl);
    }
  }

  setCapabilities(cap: CapabilitiesResult): void {
    this.scanPanel.setCapabilities(cap);
  }

  /** Opens a saved public-scan map by share id. Read only; errors show in the normal error banner. */
  async loadSharedMap(id: string): Promise<void> {
    this.callbacks.onClearError();
    const out = await requestShare(id);
    if (!out.ok) {
      this.callbacks.onShowError('Could not open this share link.', [out.message]);
      return;
    }
    const label = `Shared map: ${out.repo || 'public GitHub repository'}`;
    this.mountSession(createServerCodeSession(out.envelope.graph, label), out.envelope.notices, out.envelope.incomplete);
    this.scanPanel.setShareLink(id, out.expiresAt);
    this.callbacks.onAnnounce(`Opened saved map for ${out.repo || 'a public repository'}.`);
  }

  showShareUnavailable(): void {
    this.callbacks.onShowError('Share links are not available here.', [
      'This server does not keep saved results. Run a new scan instead.',
    ]);
  }

  getSession(): CodeMapSession {
    return this.session;
  }

  resetToSample(): void {
    this.mountSession(createBuiltInCodeSession(BUILT_IN_CODE_GRAPH));
    this.callbacks.onAnnounce(
      `Reset to built-in sample project ${BUILT_IN_CODE_GRAPH.graph_id}.`
    );
  }

  mountSession(
    session: CodeMapSession,
    notices: string[] = [],
    incomplete = false
  ): void {
    this.destroyGraph();
    this.session = session;
    this.serverNotices = [...notices];
    this.serverIncomplete = incomplete;
    this.selectedFileId = this.pickDefaultFile(session.graph);
    this.searchQuery = '';
    this.depth = 2;
    this.includeImports = true;
    this.includeTypeOnly = true;
    this.nodeCap = 150;
    this.coverageExpanded = false;
    this.scanPanel.setSessionContext({
      scannedAt: session.graph.scanned_at,
      isServerSession: session.source.origin === 'server',
    });
    this.render();
    this.callbacks.onSessionChanged();
  }

  setVisible(visible: boolean): void {
    if (visible) {
      this.rootEl.removeAttribute('hidden');
      this.render();
      if (this.cy) {
        this.cy.resize();
        this.fitReadable(28);
      }
    } else {
      this.rootEl.setAttribute('hidden', 'true');
    }
  }

  selectFile(fileId: string): void {
    if (!this.session.graph.files.some((f) => f.id === fileId)) return;
    this.selectedFileId = fileId;
    this.nodeCap = 150;
    this.render();
  }

  setLeftTab(tab: CodeLeftTab): void {
    this.leftTab = tab;
    this.renderLeftPane();
  }

  private pickDefaultFile(graph: CodeGraph): string | null {
    if (graph.files.length === 0) return null;
    const h = hubs(graph, { top: 1 });
    if (h.top_fan_in.length > 0) {
      return h.top_fan_in[0].id;
    }
    return graph.files[0].id;
  }

  render(): void {
    this.renderAlerts();
    this.renderCoveragePanel();

    const graph = this.session.graph;
    if (graph.files.length === 0) {
      this.workbenchGrid.setAttribute('hidden', 'true');
      this.destroyGraph();
      clearAndAppend(this.emptySlot, [
        el('div', { className: 'code-empty-card' }, [
          el('h2', {}, ['No files in this codegraph']),
          el('p', {}, [
            'This codegraph contains 0 scanned files. Check the "What this scan understood" panel above for skipped extensions, scan limits, or warnings.',
          ]),
        ]),
      ]);
      return;
    }

    this.workbenchGrid.removeAttribute('hidden');
    clearAndAppend(this.emptySlot, []);
    if (!this.selectedFileId || !graph.files.some((f) => f.id === this.selectedFileId)) {
      this.selectedFileId = this.pickDefaultFile(graph);
    }

    this.renderLeftPane();
    this.renderGraphPane();
    this.renderInspectorPane();
  }

  private renderAlerts(): void {
    const graph = this.session.graph;
    const banners: HTMLElement[] = [];

    if (graph.graph_id === BUILT_IN_CODE_GRAPH.graph_id) {
      banners.push(
        el(
          'div',
          { className: 'code-banner code-banner-info', attrs: { role: 'status' } },
          [
            el('strong', {}, ['Exploring the built-in sample: ']),
            'pick any file on the left to trace its imports, or scan your own repo above when you are ready.',
          ]
        )
      );
    }

    if (this.serverIncomplete || hasIncompleteScanNotice(graph)) {
      banners.push(
        el(
          'div',
          {
            id: 'code-incomplete-banner',
            className: 'code-banner code-banner-warn',
            attrs: { role: 'status' },
          },
          [
            el('strong', {}, ['INCOMPLETE SCAN: ']),
            'some files could not be read. Check the warnings in "What this scan understood" before relying on completeness.',
          ]
        )
      );
    }

    if (graph.stats.truncated) {
      banners.push(
        el(
          'div',
          {
            id: 'code-truncated-banner',
            className: 'code-banner code-banner-warn',
            attrs: { role: 'status' },
          },
          [
            el('strong', {}, ['TRUNCATED SCAN: ']),
            'This scan hit a hard limit and is NOT complete. Check the warnings in "What this scan understood" before drawing conclusions.',
          ]
        )
      );
    }

    if (graph.stats.parse_error_files > 0) {
      banners.push(
        el(
          'div',
          {
            id: 'code-parse-error-banner',
            className: 'code-banner code-banner-info',
            attrs: { role: 'status' },
          },
          [
            el('strong', {}, ['Parse errors detected: ']),
            `${graph.stats.parse_error_files} file(s) had syntax errors; imports in those files may be incomplete.`,
          ]
        )
      );
    }

    clearAndAppend(this.alertsSlot, banners);
  }

  private renderCoveragePanel(): void {
    const graph = this.session.graph;
    const runtimeEdges = graph.stats.edges - graph.stats.type_only_edges;
    const unresolvedCounts = countUnresolvedByClass(graph);
    const cyc = cycles(graph, { includeTypeOnly: true });

    const details = el(
      'details',
      {
        id: 'code-coverage-details',
        className: 'collapsible-panel code-coverage-panel',
        ...(this.coverageExpanded ? { attrs: { open: 'true' } } : {}),
      },
      [
        el('summary', { className: 'collapsible-summary' }, [
          el('span', {}, ['What this scan understood']),
          el('span', { className: 'meta-pill tabular' }, [
            `${graph.stats.files} files · ${graph.stats.edges} edges · ${graph.stats.unresolved} unresolved · ${cyc.runtime.length} runtime cycle(s)`,
          ]),
          graph.warnings.length > 0
            ? el('span', { className: 'meta-pill code-cov-warn-pill' }, [
                `${graph.warnings.length} warning(s), open for details`,
              ])
            : null,
        ]),
        el('div', { className: 'collapsible-body code-coverage-body' }, [
          el('div', { className: 'code-coverage-grid' }, [
            el('div', { className: 'code-cov-card' }, [
              el('div', { className: 'code-cov-label' }, ['Scanned graph']),
              el('div', { className: 'code-cov-val tabular' }, [
                `${graph.stats.files} files · ${graph.stats.edges} edges`,
              ]),
              el('div', { className: 'code-cov-sub' }, [
                `Runtime ${runtimeEdges} · Type-only ${graph.stats.type_only_edges} · Dynamic ${graph.stats.dynamic_edges}`,
              ]),
            ]),
            el('div', { className: 'code-cov-card' }, [
              el('div', { className: 'code-cov-label' }, ['Config & resolution']),
              el('div', { className: 'code-cov-val mono' }, [
                graph.config.tsconfig ?? 'No tsconfig (ESNext/Bundler default)',
              ]),
              el('div', { className: 'code-cov-sub' }, [
                `Path aliases applied: ${graph.config.paths_aliases_applied ? 'yes' : 'no'} · tsconfig errors: ${graph.config.tsconfig_errors.length} · Project refs not followed: ${graph.config.project_references_not_followed.length}`,
              ]),
            ]),
            el('div', { className: 'code-cov-card' }, [
              el('div', { className: 'code-cov-label' }, ['Unresolved & external']),
              el('div', { className: 'code-cov-val tabular' }, [
                `${graph.stats.unresolved} unresolved · ${graph.external.length} external package(s)`,
              ]),
              el('div', { className: 'code-cov-sub' }, [
                UNRESOLVED_CLASS_ORDER.filter((cls) => unresolvedCounts[cls] > 0)
                  .map((cls) => `${cls}: ${unresolvedCounts[cls]}`)
                  .join(' · ') || 'All scanned specifiers resolved or external',
              ]),
            ]),
            el('div', { className: 'code-cov-card' }, [
              el('div', { className: 'code-cov-label' }, ['Skipped & limits']),
              el('div', { className: 'code-cov-val tabular' }, [
                `Symlinks ${graph.skipped.symlinks} · Over-size ${graph.skipped.over_file_cap} · .d.ts ${graph.skipped.declaration_files}`,
              ]),
              el('div', { className: 'code-cov-sub' }, [
                graph.skipped.unsupported.length > 0
                  ? `Unsupported: ${graph.skipped.unsupported.slice(0, 8).map((u) => `${u.ext} (${u.count})`).join(', ')}`
                  : 'No unsupported extensions skipped',
              ]),
            ]),
          ]),
          graph.config.tsconfig_errors.length > 0
            ? el('div', { className: 'code-cov-note' }, [
                el('strong', {}, ['tsconfig errors: ']),
                graph.config.tsconfig_errors.slice(0, 5).join(' | '),
              ])
            : null,
          this.serverNotices.length > 0
            ? el('div', { className: 'code-cov-note' }, [
                el('strong', {}, ['Notices: ']),
                this.serverNotices.join(' | '),
              ])
            : null,
          graph.warnings.length > 0
            ? el('div', { className: 'code-cov-note' }, [
                el('strong', {}, ['Warnings: ']),
                graph.warnings.slice(0, 8).join(' | '),
              ])
            : null,
          el('p', { className: 'code-not-followed-note' }, [CODE_NOT_FOLLOWED_LINE]),
        ]),
      ]
    );

    details.addEventListener('toggle', () => {
      this.coverageExpanded = (details as HTMLDetailsElement).open;
    });

    clearAndAppend(this.coverageSlot, [details]);
  }

  private renderLeftPane(): void {
    const graph = this.session.graph;
    const cyc = cycles(graph, { includeTypeOnly: true });
    const cycleMemberSet = new Set<string>();
    for (const c of cyc.including_type_only) {
      for (const m of c.members) cycleMemberSet.add(m);
    }

    const tabs: Array<{ id: CodeLeftTab; label: string }> = [
      { id: 'files', label: `Files (${graph.files.length})` },
      { id: 'overview', label: `Overview (${cyc.including_type_only.length} cycles)` },
      { id: 'unresolved', label: `Unresolved (${graph.unresolved.length})` },
    ];

    clearAndAppend(this.leftTabsSlot, [
      el(
        'div',
        { className: 'segmented code-subtabs', attrs: { role: 'group', 'aria-label': 'Explorer view' } },
        tabs.map((t) =>
          el(
            'button',
            {
              id: `code-subtab-${t.id}`,
              attrs: {
                type: 'button',
                'aria-pressed': String(this.leftTab === t.id),
              },
              on: {
                click: () => this.setLeftTab(t.id),
              },
            },
            [t.label]
          )
        )
      ),
    ]);

    if (this.leftTab === 'files') {
      const searchInput = el('input', {
        id: 'code-file-search',
        className: 'code-search-input',
        attrs: {
          type: 'search',
          placeholder: 'Filter files by path...',
          'aria-label': 'Filter files by path',
          value: this.searchQuery,
        },
        on: {
          input: (ev) => {
            this.searchQuery = (ev.target as HTMLInputElement).value;
            this.renderFilesList(cycleMemberSet);
          },
        },
      });
      // Only replace search bar if not already focused inside it
      if (document.activeElement?.id !== 'code-file-search') {
        clearAndAppend(this.leftSearchSlot, [searchInput]);
      }
      this.renderFilesList(cycleMemberSet);
      return;
    }

    clearAndAppend(this.leftSearchSlot, []);

    if (this.leftTab === 'overview') {
      this.renderOverviewList(cyc);
      return;
    }

    this.renderUnresolvedList();
  }

  private renderFilesList(cycleMemberSet: ReadonlySet<string>): void {
    const graph = this.session.graph;
    const fanIn = new Map<string, number>();
    const fanOut = new Map<string, number>();
    for (const e of graph.edges) {
      if (e.from === e.to) continue;
      fanOut.set(e.from, (fanOut.get(e.from) ?? 0) + 1);
      fanIn.set(e.to, (fanIn.get(e.to) ?? 0) + 1);
    }

    const filtered = filterCodeFiles(graph.files, this.searchQuery, 500);
    const children: HTMLElement[] = [];

    if (filtered.truncated) {
      children.push(
        el('div', { className: 'code-list-cap-note' }, [
          `Showing 500 of ${filtered.totalMatching} matching files — refine search to see others.`,
        ])
      );
    }

    if (filtered.items.length === 0) {
      children.push(
        el('div', { className: 'empty-state' }, [
          'No files match the current search filter.',
        ])
      );
    } else {
      const list = el(
        'ul',
        { className: 'service-list' },
        filtered.items.map((f) => {
          const isSelected = f.id === this.selectedFileId;
          const inCycle = cycleMemberSet.has(f.id);
          return el('li', {}, [
            el(
              'button',
              {
                className: `service-row-btn code-file-row${isSelected ? ' is-selected' : ''}`,
                attrs: {
                  type: 'button',
                  'aria-current': String(isSelected),
                  'data-file-id': f.id,
                },
                on: {
                  click: () => this.selectFile(f.id),
                },
              },
              [
                el('div', { className: 'service-row-top' }, [
                  el('span', { className: 'service-name mono code-path-wrap' }, [f.id]),
                ]),
                el('div', { className: 'service-row-meta tabular' }, [
                  el('span', {}, [`in: ${fanIn.get(f.id) ?? 0}`]),
                  el('span', {}, [`out: ${fanOut.get(f.id) ?? 0}`]),
                  inCycle ? el('span', { className: 'code-tag code-tag-cycle' }, ['in cycle']) : null,
                  f.parse_errors > 0
                    ? el('span', { className: 'code-tag code-tag-warn' }, [`${f.parse_errors} parse err`])
                    : null,
                ]),
              ]
            ),
          ]);
        })
      );
      children.push(list);
    }

    clearAndAppend(this.leftBodySlot, children);
  }

  private renderOverviewList(cyc: ReturnType<typeof cycles>): void {
    const graph = this.session.graph;
    const h = hubs(graph, { top: 10 });

    const sections: HTMLElement[] = [];

    // Cycles section
    const cycleItems: HTMLElement[] = [];
    if (cyc.including_type_only.length === 0) {
      cycleItems.push(el('p', { className: 'code-muted-line' }, ['No import cycles detected in this scan.']));
    } else {
      for (const c of cyc.including_type_only.slice(0, 50)) {
        const tagText = c.type_only_cycle ? 'type-only cycle' : 'runtime cycle';
        const tagClass = c.type_only_cycle ? 'code-tag code-tag-type' : 'code-tag code-tag-cycle';
        cycleItems.push(
          el('div', { className: 'code-overview-card' }, [
            el('div', { className: 'code-overview-card-head' }, [
              el('span', { className: tagClass }, [tagText]),
              el('span', { className: 'tabular code-muted-line' }, [`${c.members.length} file(s)`]),
            ]),
            el(
              'div',
              { className: 'code-cycle-path' },
              c.example_path.flatMap((m, idx) => {
                const btn = el(
                  'button',
                  {
                    className: 'code-link-btn mono',
                    attrs: { type: 'button', 'data-file-id': m },
                    on: { click: () => this.selectFile(m) },
                  },
                  [m]
                );
                return idx < c.example_path.length - 1 ? [btn, ' → '] : [btn];
              })
            ),
          ])
        );
      }
    }

    sections.push(
      el('div', { className: 'code-overview-section' }, [
        el('h3', { className: 'code-section-heading' }, [
          `Import cycles (${cyc.runtime.length} runtime, ${cyc.type_only_only.length} type-only)`,
        ]),
        ...cycleItems,
      ])
    );

    // Top hubs by fan-in
    sections.push(
      el('div', { className: 'code-overview-section' }, [
        el('h3', { className: 'code-section-heading' }, ['Top hubs by fan-in (imported by)']),
        h.top_fan_in.length === 0
          ? el('p', { className: 'code-muted-line' }, ['None'])
          : el(
              'ul',
              { className: 'service-list' },
              h.top_fan_in.map((item) =>
                el('li', {}, [
                  el(
                    'button',
                    {
                      className: `service-row-btn code-file-row${item.id === this.selectedFileId ? ' is-selected' : ''}`,
                      attrs: {
                        type: 'button',
                        'aria-current': String(item.id === this.selectedFileId),
                        'data-file-id': item.id,
                      },
                      on: { click: () => this.selectFile(item.id) },
                    },
                    [
                      el('div', { className: 'service-row-top' }, [
                        el('span', { className: 'service-name mono code-path-wrap' }, [item.id]),
                      ]),
                      el('div', { className: 'service-row-meta tabular' }, [
                        el('span', {}, [`direct importers: ${item.fan_in}`]),
                        el('span', {}, [`transitive: ${item.transitive_importers ?? 0}`]),
                        el('span', {}, [`imports: ${item.fan_out}`]),
                      ]),
                    ]
                  ),
                ])
              )
            ),
      ])
    );

    // Top hubs by fan-out
    sections.push(
      el('div', { className: 'code-overview-section' }, [
        el('h3', { className: 'code-section-heading' }, ['Top hubs by fan-out (imports)']),
        h.top_fan_out.length === 0
          ? el('p', { className: 'code-muted-line' }, ['None'])
          : el(
              'ul',
              { className: 'service-list' },
              h.top_fan_out.map((item) =>
                el('li', {}, [
                  el(
                    'button',
                    {
                      className: `service-row-btn code-file-row${item.id === this.selectedFileId ? ' is-selected' : ''}`,
                      attrs: {
                        type: 'button',
                        'aria-current': String(item.id === this.selectedFileId),
                        'data-file-id': item.id,
                      },
                      on: { click: () => this.selectFile(item.id) },
                    },
                    [
                      el('div', { className: 'service-row-top' }, [
                        el('span', { className: 'service-name mono code-path-wrap' }, [item.id]),
                      ]),
                      el('div', { className: 'service-row-meta tabular' }, [
                        el('span', {}, [`direct imports: ${item.fan_out}`]),
                        el('span', {}, [`importers: ${item.fan_in}`]),
                      ]),
                    ]
                  ),
                ])
              )
            ),
      ])
    );

    clearAndAppend(this.leftBodySlot, sections);
  }

  private renderUnresolvedList(): void {
    const graph = this.session.graph;
    if (graph.unresolved.length === 0) {
      clearAndAppend(this.leftBodySlot, [
        el('div', { className: 'empty-state' }, ['No unresolved specifiers recorded in this scan.']),
      ]);
      return;
    }

    const grouped = new Map<UnresolvedClass, typeof graph.unresolved>();
    for (const u of graph.unresolved) {
      let arr = grouped.get(u.class);
      if (!arr) {
        arr = [];
        grouped.set(u.class, arr);
      }
      arr.push(u);
    }

    const blocks: HTMLElement[] = [];
    for (const cls of UNRESOLVED_CLASS_ORDER) {
      const items = grouped.get(cls);
      if (!items || items.length === 0) continue;

      blocks.push(
        el('div', { className: 'code-overview-section' }, [
          el('h3', { className: 'code-section-heading' }, [`${cls} (${items.length})`]),
          el('p', { className: 'code-muted-line' }, [describeUnresolvedClass(cls, graph)]),
          el(
            'ul',
            { className: 'code-unresolved-list' },
            items.slice(0, 100).map((u) =>
              el('li', { className: 'code-unresolved-row' }, [
                el(
                  'button',
                  {
                    className: 'code-link-btn mono',
                    attrs: { type: 'button', 'data-file-id': u.from },
                    on: { click: () => this.selectFile(u.from) },
                  },
                  [`${u.from}:${u.line}`]
                ),
                el('span', { className: 'mono code-spec-pill' }, [u.specifier]),
              ])
            )
          ),
          items.length > 100
            ? el('p', { className: 'code-muted-line' }, [`(+${items.length - 100} more in this class)`])
            : null,
        ])
      );
    }

    clearAndAppend(this.leftBodySlot, blocks);
  }

  private renderGraphPane(): void {
    const graph = this.session.graph;
    if (!this.selectedFileId) {
      this.destroyGraph();
      return;
    }

    const depthSelect = el('select', {
      id: 'code-depth-select',
      className: 'code-compact-select',
      attrs: { 'aria-label': 'Change reach depth' },
      on: {
        change: (ev) => {
          this.depth = Number((ev.target as HTMLSelectElement).value);
          this.renderGraphPane();
          this.renderInspectorPane();
        },
      },
    });
    for (const d of [1, 2, 3, 4]) {
      const opt = el('option', { attrs: { value: String(d) } }, [`Depth ${d}`]);
      if (d === this.depth) opt.selected = true;
      depthSelect.appendChild(opt);
    }

    const importsCheckbox = el('input', {
      id: 'code-toggle-imports',
      attrs: {
        type: 'checkbox',
        ...(this.includeImports ? { checked: 'true' } : {}),
      },
      on: {
        change: (ev) => {
          this.includeImports = (ev.target as HTMLInputElement).checked;
          this.renderGraphPane();
        },
      },
    });

    const typeOnlyCheckbox = el('input', {
      id: 'code-toggle-type-only',
      attrs: {
        type: 'checkbox',
        ...(this.includeTypeOnly ? { checked: 'true' } : {}),
      },
      on: {
        change: (ev) => {
          this.includeTypeOnly = (ev.target as HTMLInputElement).checked;
          this.renderGraphPane();
          this.renderInspectorPane();
        },
      },
    });

    clearAndAppend(this.graphControlsSlot, [
      depthSelect,
      el('label', { className: 'code-check-label' }, [importsCheckbox, 'Imports']),
      el('label', { className: 'code-check-label' }, [typeOnlyCheckbox, 'Type-only']),
      el(
        'button',
        {
          className: 'btn btn-sm',
          attrs: { type: 'button', 'aria-label': 'Zoom in focus graph' },
          on: { click: () => this.zoomIn() },
        },
        ['Zoom +']
      ),
      el(
        'button',
        {
          className: 'btn btn-sm',
          attrs: { type: 'button', 'aria-label': 'Zoom out focus graph' },
          on: { click: () => this.zoomOut() },
        },
        ['Zoom −']
      ),
      el(
        'button',
        {
          className: 'btn btn-sm',
          attrs: { type: 'button', 'aria-label': 'Fit focus graph' },
          on: { click: () => this.fit() },
        },
        ['Fit']
      ),
    ]);

    const focus = buildCodeFocusGraph(graph, this.selectedFileId, {
      depth: this.depth,
      includeImports: this.includeImports,
      includeTypeOnly: this.includeTypeOnly,
      includeDynamic: true,
      nodeCap: this.nodeCap,
    });

    if (focus.capped) {
      clearAndAppend(this.graphCapSlot, [
        el('div', { className: 'code-graph-cap-bar' }, [
          el('span', { className: 'tabular' }, [
            `Showing ${focus.nodes.length} of ${focus.totalNodesBeforeCap} connected files (cap ${focus.nodeCap}).`,
          ]),
          focus.nodeCap < 1500
            ? el(
                'button',
                {
                  className: 'btn btn-sm',
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      this.nodeCap = Math.min(1500, this.nodeCap + 150);
                      this.renderGraphPane();
                    },
                  },
                },
                ['Show more (+150)']
              )
            : null,
        ]),
      ]);
    } else {
      clearAndAppend(this.graphCapSlot, []);
    }

    if (!this.rootEl.hasAttribute('hidden')) {
      this.mountCytoscape(focus);
    }
  }

  private mountCytoscape(focus: CodeFocusGraph): void {
    const graphKey = JSON.stringify({
      id: this.session.id,
      selected: focus.selectedId,
      nodes: focus.nodes.map((n) => [n.id, n.role, n.inCycle]),
      edges: focus.edges.map((e) => [e.source, e.target, e.kind, e.typeOnly, e.inCycle]),
    });

    if (this.cy && graphKey === this.lastGraphKey) {
      return;
    }

    this.destroyGraph();
    this.lastGraphKey = graphKey;

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const transitionMs = prefersReducedMotion ? 0 : 120;

    const elements: ElementDefinition[] = [
      ...focus.nodes.map((n) => ({
        data: {
          id: n.id,
          label: n.label,
        },
        position: { x: n.x, y: n.y },
        classes: [
          `role-${n.role}`,
          n.inCycle ? 'in-cycle' : '',
          n.runtimeReachable ? 'reach-runtime' : 'reach-type',
        ]
          .filter(Boolean)
          .join(' '),
      })),
      ...focus.edges.map((e) => ({
        data: {
          id: e.id,
          source: e.source,
          target: e.target,
          label: e.dynamic ? 'dynamic' : e.typeOnly ? 'type' : '',
        },
        classes: [
          e.dynamic ? 'edge-dynamic' : e.typeOnly ? 'edge-type-only' : 'edge-runtime',
          e.inCycle ? 'edge-cycle' : '',
        ]
          .filter(Boolean)
          .join(' '),
      })),
    ];

    this.cy = cytoscape({
      container: this.graphCanvasEl,
      elements,
      layout: {
        name: 'preset',
        fit: true,
        padding: 36,
      },
      minZoom: 0.2,
      maxZoom: 2.5,
      style: [
        {
          selector: 'node',
          style: {
            shape: 'round-rectangle',
            'corner-radius': 14,
            width: 196,
            height: 58,
            'background-color': '#ffffff',
            'background-opacity': 0.96,
            label: 'data(label)',
            'text-wrap': 'wrap',
            'text-max-width': '168px',
            'text-valign': 'center',
            'text-halign': 'center',
            'font-family': '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
            'font-size': 11,
            'font-weight': 500,
            'line-height': 1.3,
            color: 'rgba(26,24,22,0.88)',
            'border-width': 1,
            'border-color': 'rgba(26,24,22,0.16)',
            padding: '8px',
            'transition-property': 'opacity, border-width, border-color',
            'transition-duration': transitionMs,
          } as never,
        },
        {
          selector: 'node.role-selected',
          style: {
            'background-color': '#6d001a',
            'border-color': '#6d001a',
            'border-width': 1.5,
            color: '#ffffff',
          },
        },
        {
          selector: 'node.role-importer',
          style: {
            'border-color': 'rgba(26,24,22,0.45)',
            color: '#1d1c1a',
          },
        },
        {
          selector: 'node.role-import',
          style: {
            'border-color': 'rgba(26,24,22,0.12)',
            color: 'rgba(26,24,22,0.55)',
          },
        },
        {
          selector: 'node.in-cycle',
          style: {
            'border-style': 'double',
            'border-width': 3,
            'border-color': '#dc2626',
          },
        },
        {
          selector: 'edge',
          style: {
            'curve-style': 'bezier',
            'target-arrow-shape': 'triangle',
            'arrow-scale': 0.7,
            'line-color': 'rgba(26,24,22,0.30)',
            'target-arrow-color': 'rgba(26,24,22,0.30)',
            width: 1.2,
            label: 'data(label)',
            'font-family': '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
            'font-size': 8.5,
            color: 'rgba(26,24,22,0.6)',
            'text-background-color': 'rgba(255,255,255,0.92)',
            'text-background-opacity': 1,
            'text-background-padding': '3px',
            'text-background-shape': 'round-rectangle',
            'transition-property': 'opacity, width, line-color',
            'transition-duration': transitionMs,
          } as never,
        },
        {
          selector: 'edge.edge-type-only',
          style: {
            'line-style': 'dashed',
            'line-color': 'rgba(26,24,22,0.18)',
            'target-arrow-color': 'rgba(26,24,22,0.18)',
          },
        },
        {
          selector: 'edge.edge-dynamic',
          style: {
            'line-color': 'rgba(194,32,64,0.75)',
            'target-arrow-color': 'rgba(194,32,64,0.75)',
          },
        },
        {
          selector: 'edge.edge-cycle',
          style: {
            'line-color': '#dc2626',
            'target-arrow-color': '#dc2626',
            width: 1.6,
          },
        },
      ],
    });

    this.fitReadable(36);

    this.graphCanvasEl.onkeydown = (ev: KeyboardEvent) => {
      const cy = this.cy;
      if (!cy) return;
      const step = 80;
      const pan: Record<string, [number, number]> = {
        ArrowLeft: [step, 0],
        ArrowRight: [-step, 0],
        ArrowUp: [0, step],
        ArrowDown: [0, -step],
      };
      if (pan[ev.key]) {
        cy.panBy({ x: pan[ev.key][0], y: pan[ev.key][1] });
      } else if (ev.key === '+' || ev.key === '=') {
        this.zoomIn();
      } else if (ev.key === '-') {
        this.zoomOut();
      } else if (ev.key === '0') {
        this.fit();
      } else {
        return;
      }
      ev.preventDefault();
    };

    this.cy.on('tap', 'node', (evt) => {
      const id = evt.target.id();
      if (id && id !== this.selectedFileId) {
        this.selectFile(id);
      }
    });
  }

  private renderInspectorPane(): void {
    const graph = this.session.graph;
    if (!this.selectedFileId) {
      clearAndAppend(this.inspectorBodySlot, [
        el('div', { className: 'empty-state' }, ['Select a file to inspect its imports and change reach.']),
      ]);
      return;
    }

    const fileId = this.selectedFileId;
    const fileEntry = graph.files.find((f) => f.id === fileId);
    if (!fileEntry) return;

    const directImportEdges = graph.edges
      .filter((e) => e.from === fileId && (this.includeTypeOnly || !e.type_only))
      .sort((a, b) => compareLex(a.to, b.to));

    const byRes = importedBy(graph, fileId, {
      depth: this.depth,
      includeTypeOnly: this.includeTypeOnly,
      includeDynamic: true,
    });
    const impRes = imports(graph, fileId, {
      depth: 1,
      includeTypeOnly: this.includeTypeOnly,
      includeDynamic: true,
    });
    const rev = reviewList(graph, fileId, {
      depth: this.depth,
      includeTypeOnly: this.includeTypeOnly,
      includeDynamic: true,
    });
    const cycRes = cycles(graph, { includeTypeOnly: this.includeTypeOnly });
    const relevantCycles = cycRes.including_type_only.filter((c) => c.members.includes(fileId));

    const copyBriefBtn = el(
      'button',
      {
        id: 'copy-code-reach-brief-btn',
        className: 'btn btn-primary btn-sm',
        attrs: { type: 'button' },
      },
      ['Copy change reach brief']
    );
    copyBriefBtn.addEventListener('click', () => {
      const briefText = formatCodeExportText(
        codeReachBrief(graph, fileId, {
          depth: this.depth,
          includeTypeOnly: this.includeTypeOnly,
          includeDynamic: true,
        }),
        this.session
      );
      void this.callbacks.onCopyText(
        briefText,
        copyBriefBtn,
        'Copy change reach brief',
        'change reach brief'
      );
    });

    const badges: HTMLElement[] = [];
    if (relevantCycles.length > 0) {
      badges.push(el('span', { className: 'code-tag code-tag-cycle' }, ['in cycle']));
    }
    if (looksLikeTestPath(fileId)) {
      badges.push(
        el('span', { className: 'code-tag code-tag-test' }, ['looks like a test (path heuristic)'])
      );
    }
    if (fileEntry.parse_errors > 0) {
      badges.push(
        el('span', { className: 'code-tag code-tag-warn' }, [`${fileEntry.parse_errors} parse error(s)`])
      );
    }

    // Deduplicate outgoing edges by target for crisp display while preserving kinds/lines
    const groupedImports = new Map<string, CodeGraphEdge[]>();
    for (const e of directImportEdges) {
      let arr = groupedImports.get(e.to);
      if (!arr) {
        arr = [];
        groupedImports.set(e.to, arr);
      }
      arr.push(e);
    }

    const fileUnresolved = graph.unresolved.filter((u) => u.from === fileId);

    clearAndAppend(this.inspectorBodySlot, [
      el('div', { className: 'evidence-section' }, [
        el('div', { className: 'code-inspector-head' }, [
          el('div', { className: 'mono code-selected-title' }, [fileId]),
          badges.length > 0 ? el('div', { className: 'code-badges-row' }, badges) : null,
        ]),
        el('dl', { className: 'kv-grid tabular' }, [
          el('dt', {}, ['Size']),
          el('dd', {}, [`${fileEntry.bytes} bytes · ${fileEntry.lines} lines (${fileEntry.ext})`]),
          el('dt', {}, ['Direct imports']),
          el('dd', {}, [String(impRes.total)]),
          el('dt', {}, [`Imported by (depth ≤ ${this.depth})`]),
          el('dd', {}, [`${byRes.total} file(s)`]),
        ]),
        el('div', { className: 'code-inspector-actions' }, [copyBriefBtn]),

        // Imported by
        el('div', { className: 'verify-first-block' }, [
          el('h3', {}, [`Imported by — change reach (depth ≤ ${this.depth}, total ${byRes.total})`]),
          byRes.items.length === 0
            ? el('p', { className: 'verify-note' }, ['No importing files found in this scan.'])
            : el(
                'ul',
                { className: 'code-detail-list' },
                byRes.items.slice(0, 60).map((item) =>
                  el('li', { className: 'code-detail-item' }, [
                    el('div', { className: 'code-detail-row' }, [
                      el(
                        'button',
                        {
                          className: 'code-link-btn mono',
                          attrs: { type: 'button', 'data-file-id': item.id },
                          on: { click: () => this.selectFile(item.id) },
                        },
                        [item.id]
                      ),
                      el('span', { className: 'code-tag code-tag-depth tabular' }, [`depth ${item.depth}`]),
                      el(
                        'span',
                        { className: item.runtime_reachable ? 'code-tag code-tag-runtime' : 'code-tag code-tag-type' },
                        [item.runtime_reachable ? 'runtime' : 'type-only reach']
                      ),
                      looksLikeTestPath(item.id)
                        ? el('span', { className: 'code-tag code-tag-test' }, ['test (heuristic)'])
                        : null,
                    ]),
                    item.path.length > 2
                      ? el('div', { className: 'code-path-preview mono' }, [
                          `path: ${item.path.join(' → ')}`,
                        ])
                      : null,
                  ])
                )
              ),
          byRes.items.length > 60
            ? el('p', { className: 'verify-note' }, [`(+${byRes.total - 60} more)`])
            : null,
        ]),

        // Direct imports
        el('div', { className: 'verify-first-block' }, [
          el('h3', {}, [`Imports (direct, ${groupedImports.size})`]),
          groupedImports.size === 0
            ? el('p', { className: 'verify-note' }, ['No local file imports in this scan.'])
            : el(
                'ul',
                { className: 'code-detail-list' },
                [...groupedImports.entries()].map(([target, edges]) => {
                  const hasRuntime = edges.some((e) => !e.type_only);
                  const kinds = [...new Set(edges.map((e) => e.kind))].join(', ');
                  const lines = edges.map((e) => `L${e.line}`).join(', ');
                  return el('li', { className: 'code-detail-item' }, [
                    el('div', { className: 'code-detail-row' }, [
                      el(
                        'button',
                        {
                          className: 'code-link-btn mono',
                          attrs: { type: 'button', 'data-file-id': target },
                          on: { click: () => this.selectFile(target) },
                        },
                        [target]
                      ),
                      el(
                        'span',
                        { className: hasRuntime ? 'code-tag code-tag-runtime' : 'code-tag code-tag-type' },
                        [hasRuntime ? kinds : `${kinds} (type-only)`]
                      ),
                      el('span', { className: 'code-muted-line mono' }, [lines]),
                    ]),
                  ]);
                })
              ),
        ]),

        // Cycles including this file
        el('div', { className: 'verify-first-block' }, [
          el('h3', {}, [`Cycles including this file (${relevantCycles.length})`]),
          relevantCycles.length === 0
            ? el('p', { className: 'verify-note' }, ['Not part of any detected import cycle.'])
            : el(
                'ul',
                { className: 'code-detail-list' },
                relevantCycles.map((c) =>
                  el('li', { className: 'code-detail-item' }, [
                    el('span', { className: c.type_only_cycle ? 'code-tag code-tag-type' : 'code-tag code-tag-cycle' }, [
                      c.type_only_cycle ? 'type-only cycle' : 'runtime cycle',
                    ]),
                    ' ',
                    el('span', { className: 'mono code-path-preview' }, [
                      c.example_path.join(' → '),
                    ]),
                  ])
                )
              ),
        ]),

        // Review list
        el('div', { className: 'verify-first-block' }, [
          el('h3', {}, ['Review list']),
          el('p', { className: 'verify-note' }, [
            'Files that import this file directly or indirectly; test labels use a path-name heuristic only.',
          ]),
          rev.direct.length === 0 && rev.deeper.length === 0
            ? el('p', { className: 'verify-note' }, ['No importing files to review in this scan.'])
            : el('ul', { className: 'code-detail-list' }, [
                ...rev.direct.slice(0, 30).map((item) =>
                  el('li', { className: 'code-detail-item' }, [
                    el('span', { className: 'code-tag code-tag-depth' }, ['direct']),
                    ' ',
                    el(
                      'button',
                      {
                        className: 'code-link-btn mono',
                        attrs: { type: 'button', 'data-file-id': item.id },
                        on: { click: () => this.selectFile(item.id) },
                      },
                      [item.id]
                    ),
                    item.looks_like_test
                      ? el('span', { className: 'code-tag code-tag-test' }, [
                          'looks like a test (path heuristic)',
                        ])
                      : null,
                  ])
                ),
                ...rev.deeper_counts.map((dc) =>
                  el('li', { className: 'code-detail-item tabular' }, [
                    `Depth ${dc.depth}: ${dc.count} deeper importing file(s)`,
                  ])
                ),
              ]),
        ]),

        // Unresolved specifiers in this file
        fileUnresolved.length > 0
          ? el('div', { className: 'verify-first-block' }, [
              el('h3', {}, [`Unresolved in this file (${fileUnresolved.length})`]),
              el(
                'ul',
                { className: 'code-detail-list' },
                fileUnresolved.map((u) =>
                  el('li', { className: 'code-detail-item mono' }, [
                    `L${u.line} [${u.class}] ${u.specifier}`,
                  ])
                )
              ),
            ])
          : null,
      ]),
    ]);
  }

  private zoomIn(): void {
    if (!this.cy) return;
    this.cy.zoom({
      level: Math.min(this.cy.maxZoom(), this.cy.zoom() * 1.25),
      renderedPosition: {
        x: this.graphCanvasEl.clientWidth / 2,
        y: this.graphCanvasEl.clientHeight / 2,
      },
    });
  }

  private zoomOut(): void {
    if (!this.cy) return;
    this.cy.zoom({
      level: Math.max(this.cy.minZoom(), this.cy.zoom() / 1.25),
      renderedPosition: {
        x: this.graphCanvasEl.clientWidth / 2,
        y: this.graphCanvasEl.clientHeight / 2,
      },
    });
  }

  /* Viewport only: fit the graph, but never shrink below a readable zoom.
     Tall import graphs on large repos otherwise fit to a few pixels wide.
     Below the floor we centre on the selected file and let the user pan. */
  /* The scan/load controls stay one tap away; on narrow screens they start collapsed so the graph is higher. */
  private buildScanDisclosure(): HTMLElement {
    const d = el('details', { className: 'collapsible-panel scan-disclosure' }, [
      el('summary', { className: 'collapsible-summary' }, [
        el('span', {}, ['Scan or load a codebase']),
        el('span', { className: 'control-disclosure-hint' }, ['GitHub URL, local folder or codegraph file']),
      ]),
      this.scanPanel.rootEl,
    ]) as HTMLDetailsElement;
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const narrow = window.matchMedia('(max-width: 820px)');
      d.open = !narrow.matches;
      narrow.addEventListener?.('change', (ev) => {
        d.open = !ev.matches;
      });
    } else {
      d.open = true;
    }
    return d;
  }

  private fitReadable(padding: number): void {
    const cy = this.cy;
    if (!cy) return;
    cy.fit(undefined, padding);
    const floor = 0.5;
    if (cy.zoom() < floor) {
      const sel = cy.nodes('.role-selected');
      cy.zoom(floor);
      if (sel.length > 0) {
        cy.center(sel.first());
      } else {
        cy.center();
      }
    }
    const stage = this.graphCanvasEl.parentElement;
    if (stage && stage.scrollWidth > stage.clientWidth + 1) {
      stage.scrollLeft = (stage.scrollWidth - stage.clientWidth) / 2;
    }
  }

  private fit(): void {
    if (!this.cy) return;
    this.fitReadable(36);
  }

  destroyGraph(): void {
    if (this.cy) {
      this.cy.destroy();
      this.cy = null;
    }
    this.lastGraphKey = '';
  }
}
