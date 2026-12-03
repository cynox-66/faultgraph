import './styles.css';
import snapshotData from '../../snapshot.json' with { type: 'json' };
import ch009FixtureBrief from '../../fixtures/ch009.brief.txt?raw';
import {
  computeSnapshotFingerprint,
  createBuiltInServiceSession,
  formatExportTextWithMap,
  formatMapHeaderChip,
  type MapKind,
  type MapSession,
  type ServiceMapSession,
} from '../core/mapSession.js';
import { CODE_DISCLAIMER_LINE } from '../code/analyze.js';
import type {
  ComponentRow,
  ContractType,
  DependencyRow,
  Snapshot,
} from '../types.js';
import { EMPTY_CONSUMERS_WARNING } from '../m2/index.js';
import {
  ACCEPTED_CHANGE_TYPES,
  BATCH_FORMAT_NOTE,
  BATCH_MAX_BYTES,
  exportPairs,
  parseBatchInput,
  runBatch,
  type BatchFormat,
  type BatchRowResult,
} from '../m2/batch.js';
import {
  compareWhatIf,
  WHAT_IF_HYPOTHETICAL_NOTICE,
  type WhatIfAssumption,
  type WhatIfResult,
} from '../m2/whatif.js';
import { generateBrief } from '../m3b/brief.js';
import { buildOwnerPlan, formatOwnerPlan } from '../m3b/ownerPlan.js';
import { formatBriefForCopy, type BuiltInReference } from './briefAdapter.js';
import {
  checkCodeFileSizeBeforeRead,
  createOfferMapSwitchState,
  parseAndValidateUploadedCodeGraph,
  type OfferMapSwitchState,
} from './codeGraphModel.js';
import { CodebaseModeView } from './codeMode.js';
import { WorkbenchController, type RiskFilter, type WorkbenchState } from './controller.js';
import { clearAndAppend, el } from './dom.js';
import { DependencyGraphView } from './graphView.js';
import { attachFullscreenToggle } from './fullscreen.js';
import { HelpDialog } from './helpDialog.js';
import { checkFileSizeBeforeRead, parseAndValidateUploadedMap } from './mapLoader.js';
import { detectServerCapabilities } from './serverClient.js';

const CONTRACT_TYPES: ContractType[] = ['API', 'Data', 'Event', 'Auth'];

const BUILT_IN_SNAPSHOT = snapshotData as Snapshot;
const BUILT_IN_REFERENCE: BuiltInReference = {
  snapshotId: BUILT_IN_SNAPSHOT.snapshot_id,
  fingerprint: computeSnapshotFingerprint(BUILT_IN_SNAPSHOT),
};

const appRoot = document.getElementById('app');
if (!appRoot) {
  throw new Error('Missing #app mount root');
}

// Persistent layout containers so Cytoscape canvas and focus survive updates cleanly.
const headerMetaSlot = el('div', { className: 'snapshot-meta' });
const mapBarSlot = el('section', {
  className: 'map-bar',
  attrs: { 'aria-label': 'Map source and workspace mode' },
});
const mapSwitchSlot = el('div', { className: 'map-switch-slot' });
const mapErrorSlot = el('div', { className: 'map-error-slot' });
const liveAnnouncementSlot = el('div', {
  className: 'sr-only',
  attrs: { 'aria-live': 'polite', 'aria-atomic': 'true' },
});
const controlBar = el('section', {
  className: 'control-bar',
  attrs: { 'aria-label': 'Change selector' },
});
const controlDisclosure = el(
  'details',
  { className: 'collapsible-panel control-disclosure' },
  [
    el('summary', { className: 'collapsible-summary' }, [
      el('span', {}, ['Change selector']),
      el('span', { className: 'control-disclosure-hint' }, ['pick a practice or custom change']),
    ]),
    controlBar,
  ]
);
/* Open on wide screens, collapsed on narrow ones so the graph starts higher. The user can toggle either way. */
if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const narrow = window.matchMedia('(max-width: 820px)');
  (controlDisclosure as HTMLDetailsElement).open = !narrow.matches;
  narrow.addEventListener?.('change', (ev) => {
    (controlDisclosure as HTMLDetailsElement).open = !ev.matches;
  });
} else {
  (controlDisclosure as HTMLDetailsElement).open = true;
}
const errorSlot = el('div', { attrs: { 'aria-live': 'assertive' } });
const overviewStrip = el('section', {
  className: 'overview-strip',
  attrs: { 'aria-label': 'Impact overview' },
});
const servicesFilterSlot = el('div', { className: 'filter-bar' });
const servicesListSlot = el('div', { className: 'pane-body' });
const graphCanvasEl = el('div', {
  className: 'graph-canvas',
  id: 'dependency-graph',
  attrs: { role: 'img', 'aria-label': 'Interactive dependency impact map' },
});
const graphCycleBadge = el('span', { className: 'meta-pill' });
const graphZoomLabel = el('span', {
  className: 'meta-pill tabular',
  attrs: { 'aria-label': 'Current zoom level' },
});
const graphMinimapEl = el('div', {
  className: 'graph-minimap',
  attrs: { 'aria-hidden': 'true' },
});
const evidenceBodySlot = el('div', { className: 'pane-body' });
const rulesPanelSlot = el('div', { className: 'secondary-panel' });
const briefPanelSlot = el('div', { className: 'secondary-panel' });
const batchPanelSlot = el('div', { className: 'collapsible-slot' });
const ownerPanelSlot = el('div', { className: 'collapsible-slot' });
const manualCopySlot = el('div', { className: 'manual-copy-slot' });
const helpDialogSlot = el('div', { className: 'help-dialog-slot' });
const helpDialog = new HelpDialog(helpDialogSlot);
const dropOverlay = el('div', {
  className: 'drop-overlay',
  attrs: { hidden: 'true', 'aria-hidden': 'true' },
}, ['Drop one .json snapshot file to load it in your browser']);

// Session-scoped runtime state (replaced atomically by mountWorkbench).
let activeMode: MapKind = 'service';
let activeSession: ServiceMapSession = createBuiltInServiceSession(BUILT_IN_SNAPSHOT);
let pendingSwitchBanner: OfferMapSwitchState | null = null;
let controller!: WorkbenchController;
let unsubscribeController: (() => void) | null = null;
let componentMap = new Map<string, ComponentRow>();
let edgeMap = new Map<string, DependencyRow>();

let isLoadingMap = false;
let mapLoadError: { headline: string; lines: string[] } | null = null;
let mapWarnings: string[] = [];
let shouldFocusMapError = false;
let mapInputFileEl: HTMLInputElement | null = null;
let loadMapButtonEl: HTMLButtonElement | null = null;

let activeWhatIf: WhatIfResult | null = null;
let whatIfError: string | null = null;
let lastChangeRuleSignature = '';

let batchInputText = '';
let batchResults: BatchRowResult[] | null = null;
let batchError: string | null = null;
let batchStatusNote = '';
let batchCopyFormat: BatchFormat = 'csv';

let manualCopyState: { label: string; text: string; returnFocusTo?: HTMLElement } | null = null;

const codeView = new CodebaseModeView({
  onCopyText: (text, button, restoreLabel, description) =>
    copyText(text, button, restoreLabel, description),
  onAnnounce: (msg) => {
    liveAnnouncementSlot.textContent = msg;
  },
  onSessionChanged: () => {
    if (activeMode === 'code') {
      renderHeaderMeta(controller.getState());
      renderMapBar();
    }
  },
  onTriggerLoadFile: () => {
    mapInputFileEl?.click();
  },
  onShowError: (headline, lines) => {
    mapLoadError = { headline, lines };
    shouldFocusMapError = true;
    renderMapError();
  },
  onClearError: () => {
    mapLoadError = null;
    renderMapError();
  },
  onDownloadText: (fileName, content, mimeType) => {
    downloadTextFile(fileName, content, mimeType);
  },
});

const graphView = new DependencyGraphView(graphCanvasEl, {
  onSelectService: (id) => controller.selectService(id),
  onSelectEdge: (edgeId) => controller.selectEdge(edgeId),
}, graphMinimapEl);
graphView.bindZoomLabel(graphZoomLabel);

const helpLimitsBtn = el(
  'button',
  {
    id: 'help-limits-btn',
    className: 'btn btn-sm',
    attrs: { type: 'button', 'aria-haspopup': 'dialog' },
    on: {
      click: () => helpDialog.open(helpLimitsBtn),
    },
  },
  ['Help / limits']
);

const header = el('header', { className: 'app-header' }, [
  el('div', { className: 'brand-group' }, [
    el('h1', { className: 'brand-title' }, ['Faultgraph']),
    el('span', { className: 'brand-subtitle' }, [
      'Read-only change planning workspace',
    ]),
  ]),
  el('div', { className: 'header-right' }, [headerMetaSlot, helpLimitsBtn]),
]);

const graphToolbar = el('div', { className: 'graph-toolbar' }, [
  graphCycleBadge,
  graphZoomLabel,
  el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: { type: 'button', 'aria-label': 'Zoom in' },
      on: { click: () => graphView.zoomIn() },
    },
    ['Zoom +']
  ),
  el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: { type: 'button', 'aria-label': 'Zoom out' },
      on: { click: () => graphView.zoomOut() },
    },
    ['Zoom −']
  ),
  el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: { type: 'button', 'aria-label': 'Fit graph to view' },
      on: { click: () => graphView.fit() },
    },
    ['Fit']
  ),
  el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: { type: 'button', 'aria-label': 'Clear selection' },
      on: { click: () => controller.selectService(null) },
    },
    ['Clear']
  ),
]);

const graphLegend = el('div', { className: 'graph-legend' }, [
  el('span', { className: 'legend-item' }, [
    el('span', { className: 'legend-swatch swatch-root' }),
    'Changed root (Hop 0)',
  ]),
  el('span', { className: 'legend-item' }, [
    el('span', { className: 'legend-swatch swatch-high' }),
    'Will break',
  ]),
  el('span', { className: 'legend-item' }, [
    el('span', { className: 'legend-swatch swatch-degraded' }),
    'Check these',
  ]),
  el('span', { className: 'legend-item' }, [
    el('span', { className: 'legend-swatch swatch-uncertain' }),
    'Not sure - check',
  ]),
  el('span', { className: 'legend-item' }, ['Direction: provider → consumer']),
  el('span', { className: 'legend-item' }, ['Thick border = direct hop 1']),
]);

const dependencyGraphStageEl = el('div', { className: 'graph-stage' }, [graphCanvasEl, graphMinimapEl]);
const dependencyGraphPaneEl = el('section', { className: 'pane graph-pane', attrs: { 'aria-label': 'Dependency map' } }, [
    el('div', { className: 'pane-header' }, [
      el('div', { className: 'pane-title-group' }, [
        el('h2', {}, ['Dependency map']),
        el('p', { className: 'pane-subtitle' }, [
          'Visualize service dependencies and failure propagation',
        ]),
      ]),
      graphToolbar,
    ]),
    dependencyGraphStageEl,
    graphLegend,
  ]);
attachFullscreenToggle({
  stage: dependencyGraphStageEl,
  target: dependencyGraphPaneEl,
  label: 'dependency map',
});

const mainWorkbench = el('main', { className: 'workbench-grid svc-workbench-grid' }, [
  dependencyGraphPaneEl,
  el('div', { className: 'side-stack' }, [
    el('section', { className: 'pane', attrs: { 'aria-label': 'Affected services' } }, [
      el('div', { className: 'pane-header' }, [el('h2', {}, ['Affected services'])]),
      servicesFilterSlot,
      servicesListSlot,
    ]),
    el('section', {
      className: 'pane pane-evidence',
      attrs: { 'aria-label': 'Evidence inspector' },
    }, [
      el('div', { className: 'pane-header' }, [el('h2', {}, ['Evidence inspector'])]),
      evidenceBodySlot,
    ]),
  ]),
]);

const secondarySection = el('section', {
  className: 'secondary-grid',
  attrs: { 'aria-label': 'Rules and coding-agent brief' },
}, [rulesPanelSlot, briefPanelSlot]);

const extraToolsSection = el('section', {
  className: 'tools-stack',
  attrs: { 'aria-label': 'Batch analysis and owner contract checks' },
}, [batchPanelSlot, ownerPanelSlot]);

const servicePanelWrapper = el(
  'div',
  {
    id: 'service-map-panel',
    attrs: {
      role: 'tabpanel',
      'aria-labelledby': 'tab-service-map',
    },
  },
  [controlDisclosure, errorSlot, overviewStrip, mainWorkbench, secondarySection, extraToolsSection]
);

const footer = el('footer', { className: 'app-footer' });

appRoot.append(
  header,
  mapBarSlot,
  mapSwitchSlot,
  mapErrorSlot,
  liveAnnouncementSlot,
  servicePanelWrapper,
  codeView.rootEl,
  manualCopySlot,
  helpDialogSlot,
  footer,
  dropOverlay
);

const RISK_DISPLAY: Record<string, string> = {
  High: 'Will break',
  Degraded: 'Check these',
  Uncertain: 'Not sure - check',
  NotAffected: 'Not affected',
  Root: 'Changed root',
};

function riskPill(label: 'High' | 'Degraded' | 'Uncertain' | 'NotAffected' | 'Root'): HTMLElement {
  return el('span', { className: `risk-pill risk-pill-${label.toLowerCase()}` }, [RISK_DISPLAY[label] ?? label]);
}

function downloadTextFile(fileName: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderManualCopyModal(): void {
  if (!manualCopyState) {
    clearAndAppend(manualCopySlot, []);
    return;
  }

  const textarea = el('textarea', {
    className: 'manual-copy-textarea mono',
    attrs: {
      readonly: 'true',
      rows: '10',
      'aria-label': `Manual copy text for ${manualCopyState.label}`,
    },
  });
  textarea.value = manualCopyState.text;

  const closeModal = () => {
    const returnTarget = manualCopyState?.returnFocusTo;
    manualCopyState = null;
    renderManualCopyModal();
    returnTarget?.focus();
  };

  const closeBtn = el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: { type: 'button' },
      on: { click: closeModal },
    },
    ['Close']
  );

  const dialog = el(
    'div',
    {
      className: 'manual-copy-dialog',
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': `Manual copy fallback: ${manualCopyState.label}`,
      },
      on: {
        keydown: (ev) => {
          if ((ev as KeyboardEvent).key === 'Escape') {
            ev.preventDefault();
            closeModal();
          }
        },
      },
    },
    [
      el('div', { className: 'secondary-header' }, [
        el('strong', {}, [`Clipboard unavailable — copy ${manualCopyState.label} manually:`]),
        closeBtn,
      ]),
      el('p', { className: 'rule-hint' }, [
        'Automatic clipboard copy was blocked by the browser. Select and copy the text below, then press Escape or Close.',
      ]),
      textarea,
    ]
  );

  clearAndAppend(manualCopySlot, [dialog]);
  textarea.focus();
  textarea.select();
}

async function copyText(
  text: string,
  button: HTMLButtonElement,
  restoreLabel: string,
  copyDescription: string
): Promise<void> {
  let copied = false;

  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      copied = false;
    }
  }

  if (!copied) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    try {
      area.select();
      copied = document.execCommand('copy') === true;
    } catch {
      copied = false;
    } finally {
      if (area.parentNode) {
        area.parentNode.removeChild(area);
      }
    }
  }

  if (copied) {
    button.textContent = 'Copied';
    setTimeout(() => {
      button.textContent = restoreLabel;
    }, 1500);
  } else {
    button.textContent = 'Copy manually';
    manualCopyState = {
      label: copyDescription,
      text,
      returnFocusTo: button,
    };
    renderManualCopyModal();
  }
}

function getActiveSession(): MapSession {
  return activeMode === 'code' ? codeView.getSession() : activeSession;
}

function renderFooter(): void {
  if (activeMode === 'code') {
    clearAndAppend(footer, [
      el('span', {}, [CODE_DISCLAIMER_LINE]),
      el('span', {}, [
        'Files are read in your browser and never uploaded. All paths and specifiers are rendered as plain text.',
      ]),
    ]);
    return;
  }

  clearAndAppend(footer, [
    el('span', {}, [
      'Rule R6 boundary: Outputs are simulated risk exposure from the supplied dependency table, not real outage predictions.',
    ]),
    el('span', {}, [
      'Dataset-only analysis (no source code, files, or tests inspected). Evidence text is rendered strictly as plain text.',
    ]),
  ]);
}

function renderMapSwitchBanner(): void {
  if (!pendingSwitchBanner) {
    clearAndAppend(mapSwitchSlot, []);
    return;
  }

  const bannerState = pendingSwitchBanner;
  clearAndAppend(mapSwitchSlot, [
    el(
      'div',
      {
        id: 'map-switch-banner',
        className: 'map-switch-banner',
        attrs: { role: 'status' },
      },
      [
        el('span', {}, [bannerState.message]),
        el('div', { className: 'map-switch-actions' }, [
          el(
            'button',
            {
              id: 'map-switch-accept-btn',
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  const target = bannerState.incoming;
                  pendingSwitchBanner = null;
                  renderMapSwitchBanner();
                  mapLoadError = null;
                  if (target.kind === 'code') {
                    codeView.mountSession(target);
                    setActiveMode('code');
                  } else {
                    mountWorkbench(target);
                    setActiveMode('service');
                  }
                  liveAnnouncementSlot.textContent = `Switched to map ${target.id} (${target.source.label}).`;
                },
              },
            },
            ['Switch']
          ),
          el(
            'button',
            {
              id: 'map-switch-dismiss-btn',
              className: 'btn btn-sm',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  pendingSwitchBanner = null;
                  renderMapSwitchBanner();
                },
              },
            },
            ['Dismiss']
          ),
        ]),
      ]
    ),
  ]);
}

/**
 * Shared non-intrusive switch banner hook for external map sources (e.g. MCP host / server in PR 3).
 * Never silently replaces the map the user is currently viewing.
 */
export function offerMapSwitch(session: MapSession): void {
  pendingSwitchBanner = createOfferMapSwitchState(session, getActiveSession());
  renderMapSwitchBanner();
}

function setActiveMode(mode: MapKind): void {
  if (activeMode === mode) return;
  activeMode = mode;
  mapLoadError = null;
  renderMapError();

  if (mode === 'code') {
    servicePanelWrapper.setAttribute('hidden', 'true');
    codeView.setVisible(true);
    dropOverlay.textContent = 'Drop one codegraph.json file to load it in your browser';
  } else {
    codeView.setVisible(false);
    servicePanelWrapper.removeAttribute('hidden');
    dropOverlay.textContent = 'Drop one .json snapshot file to load it in your browser';
    graphView.focusRoot();
  }

  renderHeaderMeta(controller.getState());
  renderMapBar();
  renderFooter();
  liveAnnouncementSlot.textContent =
    mode === 'code' ? 'Switched to Codebase map.' : 'Switched to Service map.';
}

async function handleMapFile(file: File): Promise<void> {
  if (activeMode === 'code') {
    const sizeErr = checkCodeFileSizeBeforeRead(file.name, file.size);
    if (sizeErr) {
      mapLoadError = {
        headline: 'Codegraph file could not be loaded.',
        lines: [sizeErr],
      };
      shouldFocusMapError = true;
      renderMapError();
      return;
    }

    isLoadingMap = true;
    renderMapBar();

    try {
      const text = await file.text();
      const outcome = parseAndValidateUploadedCodeGraph(file.name, file.size, text);
      if (!outcome.ok) {
        mapLoadError = {
          headline: outcome.headline,
          lines: outcome.lines,
        };
        shouldFocusMapError = true;
        isLoadingMap = false;
        renderMapBar();
        renderMapError();
        return;
      }

      mapLoadError = null;
      isLoadingMap = false;
      codeView.mountSession(outcome.session);
      renderHeaderMeta(controller.getState());
      renderMapBar();
      renderMapError();
      liveAnnouncementSlot.textContent = `Loaded codegraph ${outcome.session.id}: ${outcome.session.graph.stats.files} files, ${outcome.session.graph.stats.edges} edges, ${outcome.session.graph.stats.unresolved} unresolved.`;
    } catch (err: unknown) {
      mapLoadError = {
        headline: `Failed to read "${file.name}".`,
        lines: [err instanceof Error ? err.message : String(err)],
      };
      shouldFocusMapError = true;
      isLoadingMap = false;
      renderMapBar();
      renderMapError();
    }
    return;
  }

  const sizeErr = checkFileSizeBeforeRead(file.name, file.size);
  if (sizeErr) {
    mapLoadError = {
      headline: 'Map file could not be loaded.',
      lines: [sizeErr],
    };
    shouldFocusMapError = true;
    renderMapError();
    return;
  }

  isLoadingMap = true;
  renderMapBar();

  try {
    const text = await file.text();
    const outcome = parseAndValidateUploadedMap(file.name, file.size, text);
    if (!outcome.ok) {
      mapLoadError = {
        headline: outcome.headline,
        lines: outcome.lines,
      };
      shouldFocusMapError = true;
      isLoadingMap = false;
      renderMapBar();
      renderMapError();
      return;
    }

    mapLoadError = null;
    mapWarnings = outcome.warnings;
    isLoadingMap = false;
    mountWorkbench(outcome.session);
    liveAnnouncementSlot.textContent = `Loaded map ${outcome.session.id}: ${outcome.session.snapshot.components.length} services, ${outcome.session.snapshot.dependencies.length} dependencies, ${outcome.session.snapshot.changes.length} practice changes.`;
  } catch (err: unknown) {
    mapLoadError = {
      headline: `Failed to read "${file.name}".`,
      lines: [err instanceof Error ? err.message : String(err)],
    };
    shouldFocusMapError = true;
    isLoadingMap = false;
    renderMapBar();
    renderMapError();
  }
}

function setupDragAndDrop(): void {
  let dragDepth = 0;

  document.addEventListener('dragenter', (ev) => {
    if (!ev.dataTransfer?.types?.includes('Files')) return;
    ev.preventDefault();
    dragDepth += 1;
    dropOverlay.removeAttribute('hidden');
  });

  document.addEventListener('dragover', (ev) => {
    if (!ev.dataTransfer?.types?.includes('Files')) return;
    ev.preventDefault();
  });

  document.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      dropOverlay.setAttribute('hidden', 'true');
    }
  });

  document.addEventListener('drop', (ev) => {
    ev.preventDefault();
    dragDepth = 0;
    dropOverlay.setAttribute('hidden', 'true');
    const files = ev.dataTransfer?.files;
    if (!files || files.length === 0) return;
    if (files.length > 1) {
      mapLoadError = {
        headline: 'Multiple files dropped.',
        lines: ['Drop one .json snapshot file at a time.'],
      };
      shouldFocusMapError = true;
      renderMapError();
      return;
    }
    void handleMapFile(files[0]);
  });
}

function renderHeaderMeta(state: WorkbenchState): void {
  if (activeMode === 'code') {
    const codeSession = codeView.getSession();
    const g = codeSession.graph;
    const pills = [
      el('span', { className: 'meta-pill map-chip' }, [
        formatMapHeaderChip(codeSession),
      ]),
      el('span', { className: 'meta-pill tabular' }, [
        `${g.stats.files} files · ${g.stats.edges} edges · ${g.stats.unresolved} unresolved`,
      ]),
    ];
    if (g.stats.truncated) {
      pills.push(el('span', { className: 'meta-pill meta-pill-warn' }, ['TRUNCATED']));
    }
    clearAndAppend(headerMetaSlot, pills);
    return;
  }

  const snap = activeSession.snapshot;
  const pills = [
    el('span', { className: 'meta-pill map-chip' }, [
      formatMapHeaderChip(activeSession),
    ]),
    el('span', { className: 'meta-pill tabular' }, [
      `${snap.components.length} services · ${snap.dependencies.length} edges · ${snap.changes.length} practice changes`,
    ]),
  ];
  if (state.rulesModified) {
    pills.push(
      el('span', { className: 'meta-pill meta-pill-warn' }, ['Modified assumptions active'])
    );
  }
  clearAndAppend(headerMetaSlot, pills);
}

function renderMapBar(): void {
  const isCode = activeMode === 'code';

  const serviceTab = el(
    'button',
    {
      id: 'tab-service-map',
      className: 'mode-tab',
      attrs: {
        type: 'button',
        role: 'tab',
        'aria-selected': String(!isCode),
        'aria-controls': 'service-map-panel',
        tabindex: isCode ? '-1' : '0',
      },
      on: {
        click: () => setActiveMode('service'),
      },
    },
    ['Service map']
  );

  const codeTab = el(
    'button',
    {
      id: 'tab-codebase-map',
      className: 'mode-tab',
      attrs: {
        type: 'button',
        role: 'tab',
        'aria-selected': String(isCode),
        'aria-controls': 'codebase-map-panel',
        tabindex: isCode ? '0' : '-1',
      },
      on: {
        click: () => setActiveMode('code'),
      },
    },
    ['Codebase map']
  );

  const tabList = el(
    'div',
    {
      className: 'mode-tablist',
      attrs: { role: 'tablist', 'aria-label': 'Map mode' },
      on: {
        keydown: (ev) => {
          const ke = ev as KeyboardEvent;
          if (ke.key === 'ArrowRight' || ke.key === 'ArrowLeft') {
            ke.preventDefault();
            const nextMode: MapKind = activeMode === 'service' ? 'code' : 'service';
            setActiveMode(nextMode);
            (nextMode === 'code'
              ? document.getElementById('tab-codebase-map')
              : document.getElementById('tab-service-map')
            )?.focus();
          } else if (ke.key === 'Home') {
            ke.preventDefault();
            setActiveMode('service');
            document.getElementById('tab-service-map')?.focus();
          } else if (ke.key === 'End') {
            ke.preventDefault();
            setActiveMode('code');
            document.getElementById('tab-codebase-map')?.focus();
          }
        },
      },
    },
    [serviceTab, codeTab]
  );

  const fileInput = el('input', {
    id: 'load-map-file-input',
    className: 'sr-only',
    attrs: {
      type: 'file',
      accept: '.json,application/json',
      'aria-label': isCode ? 'Choose codegraph JSON file' : 'Choose snapshot JSON file',
    },
    on: {
      change: () => {
        const f = fileInput.files?.[0];
        if (f) {
          void handleMapFile(f);
        }
        fileInput.value = '';
      },
    },
  });
  mapInputFileEl = fileInput;

  const loadLabel = isCode
    ? isLoadingMap
      ? 'Loading codegraph…'
      : 'Load codegraph.json'
    : isLoadingMap
      ? 'Loading map…'
      : 'Load map (.json)';

  const loadBtn = el(
    'button',
    {
      id: 'load-map-btn',
      className: 'btn btn-sm',
      attrs: {
        type: 'button',
        ...(isLoadingMap ? { disabled: 'true' } : {}),
      },
      on: {
        click: () => mapInputFileEl?.click(),
      },
    },
    [loadLabel]
  );
  loadMapButtonEl = loadBtn;

  const currentSession = getActiveSession();
  const resetBtn =
    currentSession.source.origin !== 'built-in'
      ? el(
          'button',
          {
            id: 'reset-built-in-btn',
            className: 'btn btn-sm',
            attrs: { type: 'button' },
            on: {
              click: () => {
                mapLoadError = null;
                if (activeMode === 'code') {
                  codeView.resetToSample();
                } else {
                  mapWarnings = [];
                  mountWorkbench(createBuiltInServiceSession(BUILT_IN_SNAPSHOT));
                  liveAnnouncementSlot.textContent = `Reset to built-in practice map ${BUILT_IN_SNAPSHOT.snapshot_id}.`;
                }
              },
            },
          },
          [isCode ? 'Reset to sample project' : 'Reset to built-in map']
        )
      : null;

  const warningPill =
    !isCode && mapWarnings.length > 0
      ? el('span', { className: 'meta-pill meta-pill-warn' }, [
          mapWarnings.join(' · '),
        ])
      : null;

  clearAndAppend(mapBarSlot, [
    el('div', { className: 'mode-group' }, [tabList]),
    el('div', { className: 'map-actions' }, [
      fileInput,
      loadBtn,
      resetBtn,
      el('span', { className: 'map-privacy-note' }, [
        'Files are read in your browser and never uploaded.',
      ]),
      warningPill,
    ]),
  ]);
}

function renderMapError(): void {
  if (!mapLoadError) {
    clearAndAppend(mapErrorSlot, []);
    return;
  }

  const dismiss = () => {
    mapLoadError = null;
    renderMapError();
    loadMapButtonEl?.focus();
  };

  const closeBtn = el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: { type: 'button' },
      on: { click: dismiss },
    },
    ['Close']
  );

  const list = el(
    'ul',
    { className: 'map-error-list mono' },
    mapLoadError.lines.map((line) => el('li', {}, [line]))
  );

  const panel = el(
    'div',
    {
      id: 'map-load-error-panel',
      className: 'error-banner map-error-panel',
      attrs: { role: 'alert', tabindex: '-1' },
      on: {
        keydown: (ev) => {
          if ((ev as KeyboardEvent).key === 'Escape') {
            ev.preventDefault();
            dismiss();
          }
        },
      },
    },
    [
      el('div', { className: 'secondary-header' }, [
        el('strong', {}, [mapLoadError.headline]),
        closeBtn,
      ]),
      el('p', { className: 'rule-hint' }, [
        'The previously active map remains loaded.',
      ]),
      list,
    ]
  );

  clearAndAppend(mapErrorSlot, [panel]);
  if (shouldFocusMapError) {
    shouldFocusMapError = false;
    panel.focus();
  }
}

function renderControlBar(state: WorkbenchState): void {
  const snap = activeSession.snapshot;
  const hasPractice = snap.changes.length > 0;

  const modeToggle = el(
    'div',
    { className: 'segmented', attrs: { role: 'group', 'aria-label': 'Input mode' } },
    [
      el(
        'button',
        {
          attrs: {
            type: 'button',
            'aria-pressed': String(state.mode === 'practice'),
            ...(hasPractice ? {} : { disabled: 'true', 'aria-disabled': 'true' }),
          },
          on: {
            click: () => {
              if (hasPractice) controller.setMode('practice');
            },
          },
        },
        [`Practice changes (${snap.changes.length})`]
      ),
      el(
        'button',
        {
          attrs: { type: 'button', 'aria-pressed': String(state.mode === 'custom') },
          on: { click: () => controller.setMode('custom') },
        },
        ['Custom unseen change']
      ),
    ]
  );

  if (state.mode === 'practice' && hasPractice) {
    const selectEl = el('select', {
      id: 'practice-change-select',
      on: {
        change: (ev) => {
          const val = (ev.target as HTMLSelectElement).value;
          controller.selectPracticeChange(val);
        },
      },
    });

    for (const ch of snap.changes) {
      const comp = componentMap.get(ch.component_id);
      const label = `${ch.change_id} — ${ch.component_id} ${comp?.name ?? ''} · ${ch.change_type}`;
      const opt = el('option', { attrs: { value: ch.change_id } }, [label]);
      if (ch.change_id === state.selectedChangeId) opt.selected = true;
      selectEl.appendChild(opt);
    }

    const activeChange = snap.changes.find((c) => c.change_id === state.selectedChangeId);
    const activeComp = activeChange ? componentMap.get(activeChange.component_id) : undefined;

    const metaNodes = activeChange
      ? [
          el('div', { className: 'change-meta-line' }, [
            el('span', {}, [
              'Service: ',
              el('strong', { className: 'mono' }, [activeChange.component_id]),
              ' ',
              activeComp?.name ?? '',
            ]),
            el('span', {}, ['Type: ', el('strong', {}, [activeChange.change_type])]),
            activeChange.urgency
              ? el('span', {}, ['Urgency: ', el('strong', {}, [activeChange.urgency])])
              : null,
            activeComp?.owner ? el('span', {}, ['Owner: ', activeComp.owner]) : null,
            activeChange.description ? el('span', {}, ['Note: ', activeChange.description]) : null,
          ]),
        ]
      : [];

    clearAndAppend(controlBar, [
      el('div', { className: 'control-row' }, [
        modeToggle,
        el('div', { className: 'field field-grow' }, [
          el('label', { attrs: { for: 'practice-change-select' } }, ['Select practice change']),
          selectEl,
        ]),
      ]),
      ...metaNodes,
    ]);
    return;
  }

  const datalist = el('datalist', { id: 'service-id-options' });
  for (const comp of snap.components) {
    datalist.appendChild(
      el('option', { attrs: { value: comp.component_id } }, [`${comp.component_id} — ${comp.name}`])
    );
  }

  const serviceInput = el('input', {
    id: 'custom-service-input',
    attrs: {
      type: 'text',
      list: 'service-id-options',
      placeholder: snap.components[0] ? `e.g. ${snap.components[0].component_id}` : 'e.g. S004',
      value: state.customComponentId,
      autocomplete: 'off',
    },
  });

  const typeSelect = el('select', { id: 'custom-type-select' });
  for (const ct of ACCEPTED_CHANGE_TYPES) {
    const opt = el('option', { attrs: { value: ct } }, [ct]);
    if (ct === state.customChangeType) opt.selected = true;
    typeSelect.appendChild(opt);
  }

  const submitForm = (ev: Event) => {
    ev.preventDefault();
    controller.runCustomChange(serviceInput.value, typeSelect.value);
  };

  const form = el(
    'form',
    { className: 'control-row', on: { submit: submitForm } },
    [
      modeToggle,
      el('div', { className: 'field' }, [
        el('label', { attrs: { for: 'custom-service-input' } }, ['Service ID']),
        serviceInput,
        datalist,
      ]),
      el('div', { className: 'field' }, [
        el('label', { attrs: { for: 'custom-type-select' } }, ['Change type']),
        typeSelect,
      ]),
      el(
        'button',
        { className: 'btn btn-primary', attrs: { type: 'submit' } },
        ['Analyse change']
      ),
    ]
  );

  const emptyPracticeNote = !hasPractice
    ? el('p', { className: 'rule-hint' }, [
        'This map has 0 practice changes, so typed unseen-change mode is active.',
      ])
    : null;

  clearAndAppend(controlBar, [form, emptyPracticeNote]);
}

function renderError(state: WorkbenchState): void {
  if (!state.error) {
    clearAndAppend(errorSlot, []);
    return;
  }
  const snap = activeSession.snapshot;
  const sampleIds = snap.components
    .slice(0, 3)
    .map((c) => c.component_id)
    .join(', ');
  clearAndAppend(errorSlot, [
    el('div', { className: 'error-banner', attrs: { role: 'alert' } }, [
      `Input error: ${state.error}. Choose a valid component ID from the ${snap.components.length} loaded services${sampleIds ? ` (e.g. ${sampleIds})` : ''} and a supported change type (${ACCEPTED_CHANGE_TYPES.join(', ')}).`,
    ]),
  ]);
}

function renderOverview(state: WorkbenchState): void {
  const res = state.result;
  if (!res) {
    clearAndAppend(overviewStrip, [
      el('span', { className: 'brand-subtitle' }, [
        'Resolve the input error above to view impact results.',
      ]),
    ]);
    return;
  }

  const rootComp = componentMap.get(res.change.component_id);
  const titleText = rootComp
    ? `${res.change.component_id} ${rootComp.name}`
    : res.change.component_id;

  const isEmpty = res.affected.length === 0;

  clearAndAppend(overviewStrip, [
    el('div', { className: 'overview-target' }, [
      riskPill('Root'),
      el('span', { className: 'overview-target-name' }, [titleText]),
      el('span', { className: 'meta-pill' }, [res.change.change_type]),
      res.change.change_id ? el('span', { className: 'meta-pill mono' }, [res.change.change_id]) : null,
      isEmpty ? el('span', { className: 'meta-pill' }, ['No consumers found under the current rules.']) : null,
    ]),
    el('div', { className: 'overview-counts tabular' }, [
      el('span', { className: 'count-chip' }, ['Affected: ', String(res.affected.length)]),
      el('span', { className: 'count-chip count-chip-high' }, ['Will break: ', String(res.counts.High)]),
      el('span', { className: 'count-chip count-chip-degraded' }, [
        'Check these: ',
        String(res.counts.Degraded),
      ]),
      el('span', { className: 'count-chip count-chip-uncertain' }, [
        'Not sure - check: ',
        String(res.counts.Uncertain),
      ]),
      el('span', { className: 'count-chip' }, [
        'Not affected: ',
        String(componentMap.size - res.affected.length),
      ]),
    ]),
  ]);
}

function renderAffectedServices(state: WorkbenchState): void {
  const res = state.result;
  if (!res) {
    clearAndAppend(servicesFilterSlot, []);
    clearAndAppend(servicesListSlot, []);
    return;
  }

  const filters: Array<{ id: RiskFilter; label: string; count: number }> = [
    { id: 'All', label: 'All', count: res.affected.length },
    { id: 'High', label: 'Will break', count: res.counts.High },
    { id: 'Degraded', label: 'Check these', count: res.counts.Degraded },
    { id: 'Uncertain', label: 'Not sure - check', count: res.counts.Uncertain },
    { id: 'NotAffected', label: 'Not affected', count: componentMap.size - res.affected.length },
  ];

  const pillRow = el(
    'div',
    { className: 'filter-pills', attrs: { role: 'group', 'aria-label': 'Filter by risk label' } },
    filters.map((f) =>
      el(
        'button',
        {
          className: 'filter-pill tabular',
          attrs: { type: 'button', 'aria-pressed': String(state.riskFilter === f.id) },
          on: { click: () => controller.setRiskFilter(f.id) },
        },
        [`${f.label} (${f.count})`]
      )
    )
  );

  const existingSearch = document.getElementById('service-filter-input') as HTMLInputElement | null;
  if (existingSearch && document.activeElement === existingSearch && servicesFilterSlot.firstChild) {
    servicesFilterSlot.replaceChild(pillRow, servicesFilterSlot.firstChild);
  } else {
    const searchInput = el('input', {
      id: 'service-filter-input',
      className: 'search-input',
      attrs: {
        type: 'search',
        placeholder: 'Filter by service ID, name, or owner...',
        'aria-label': 'Filter affected services',
        value: state.searchQuery,
      },
      on: {
        input: (ev) => controller.setSearchQuery((ev.target as HTMLInputElement).value),
      },
    });
    clearAndAppend(servicesFilterSlot, [pillRow, searchInput]);
  }

  if (res.affected.length === 0) {
    const warningMsg = res.warnings.includes(EMPTY_CONSUMERS_WARNING)
      ? 'No consumers found under the current rules.'
      : 'No consumers found under the current rules.';
    clearAndAppend(servicesListSlot, [
      el('div', { className: 'empty-banner', attrs: { role: 'status' } }, [
        el('strong', {}, [warningMsg]),
        el('p', {}, [
          'This reflects only the supplied dependency table and active rule settings (such as first-hop contract matching). Try switching to Unavailable or reviewing the Rules panel below.',
        ]),
      ]),
    ]);
    return;
  }

  const query = state.searchQuery.trim().toLowerCase();

  if (state.riskFilter === 'NotAffected') {
    const affectedIds = new Set(res.affected.map((item) => item.component_id));
    const unaffected = [...componentMap.values()].filter(
      (comp) =>
        !affectedIds.has(comp.component_id) &&
        (!query ||
          comp.component_id.toLowerCase().includes(query) ||
          comp.name.toLowerCase().includes(query))
    );
    if (unaffected.length === 0) {
      clearAndAppend(servicesListSlot, [
        el('div', {}, [
          el('strong', {}, ['Every service is reachable from this change under the active rules.']),
          el('p', {}, ['Nothing is in the Not affected bucket for this change.']),
        ]),
      ]);
      return;
    }
    const ulSafe = el('ul', { className: 'service-list' });
    for (const comp of unaffected) {
      const row = el('div', { className: 'service-row-btn row-notaffected' }, [
        el('div', { className: 'service-row-top' }, [
          el('span', { className: 'service-name-group' }, [
            el('span', { className: 'service-id' }, [comp.component_id]),
            el('span', { className: 'service-name' }, [comp.name]),
          ]),
          riskPill('NotAffected'),
        ]),
        el('div', { className: 'service-row-meta tabular' }, [
          el('span', {}, ['Not affected']),
          el('span', { className: 'mono' }, ['No dependency path from the changed root under the active rules.']),
        ]),
      ]);
      ulSafe.appendChild(el('li', {}, [row]));
    }
    clearAndAppend(servicesListSlot, [ulSafe]);
    return;
  }

  const filtered = res.affected.filter((item) => {
    if (state.riskFilter !== 'All' && item.label !== state.riskFilter) return false;
    if (!query) return true;
    const comp = componentMap.get(item.component_id);
    const haystack = [
      item.component_id,
      comp?.name ?? '',
      comp?.owner ?? '',
      comp?.criticality ?? '',
      item.limiting_edge ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(query);
  });

  if (filtered.length === 0) {
    clearAndAppend(servicesListSlot, [
      el('div', { className: 'empty-banner' }, [
        el('strong', {}, ['No affected services match the active filter.']),
        el('p', {}, ['Reset the risk filter or clear the search box to see all affected services.']),
      ]),
    ]);
    return;
  }

  const ul = el('ul', { className: 'service-list' });
  for (const item of filtered) {
    const comp = componentMap.get(item.component_id);
    const isSelected = state.selectedServiceId === item.component_id && !state.selectedEdgeId;
    const btn = el(
      'button',
      {
        className: `service-row-btn row-${item.label.toLowerCase()}`,
        attrs: {
          type: 'button',
          'aria-current': isSelected ? 'true' : 'false',
        },
        on: { click: () => controller.selectService(item.component_id) },
      },
      [
        el('div', { className: 'service-row-top' }, [
          el('span', { className: 'service-name-group' }, [
            el('span', { className: 'service-id' }, [item.component_id]),
            el('span', { className: 'service-name' }, [comp?.name ?? item.component_id]),
          ]),
          riskPill(item.label),
        ]),
        el('div', { className: 'service-row-meta tabular' }, [
          el('span', {}, [`Hop ${item.hops}`]),
          comp?.owner ? el('span', {}, [comp.owner]) : null,
          comp?.criticality ? el('span', {}, [comp.criticality]) : null,
          el('span', { className: 'mono' }, [
            item.limiting_edge ? `Limiting: ${item.limiting_edge}` : 'No weaker edge',
          ]),
        ]),
      ]
    );
    ul.appendChild(el('li', {}, [btn]));
  }

  clearAndAppend(servicesListSlot, [ul]);
}

function runWhatIf(edgeId: string, assume: WhatIfAssumption): void {
  const res = controller.getState().result;
  if (!res) return;
  try {
    activeWhatIf = compareWhatIf(activeSession.snapshot, res.change, res.rules, {
      edge_id: edgeId,
      assume,
    });
    whatIfError = null;
  } catch (err: unknown) {
    whatIfError = err instanceof Error ? err.message : String(err);
  }
  renderEvidenceInspector(controller.getState());
}

function isEligibleWhatIfEdge(edge: DependencyRow): boolean {
  const s = (edge.strength ?? '').trim();
  const e = (edge.evidence ?? '').trim();
  return s === '' || s === 'Unknown' || e === '' || e === 'Unknown' || e === 'Inferred';
}

function buildWhatIfControlsForEdge(edge: DependencyRow): HTMLElement {
  const strength = (edge.strength ?? '').trim();
  const isKnownStrength = strength === 'Hard' || strength === 'Soft';

  const buttons: HTMLButtonElement[] = [];
  if (isKnownStrength) {
    buttons.push(
      el(
        'button',
        {
          className: 'btn btn-sm',
          attrs: { type: 'button' },
          on: { click: () => runWhatIf(edge.edge_id, 'confirm') },
        },
        [`Confirm this edge (stays ${strength})`]
      )
    );
  } else {
    buttons.push(
      el(
        'button',
        {
          className: 'btn btn-sm',
          attrs: { type: 'button' },
          on: { click: () => runWhatIf(edge.edge_id, 'confirm-as-hard') },
        },
        ['Assume Hard and confirmed']
      ),
      el(
        'button',
        {
          className: 'btn btn-sm',
          attrs: { type: 'button' },
          on: { click: () => runWhatIf(edge.edge_id, 'confirm-as-soft') },
        },
        ['Assume Soft and confirmed']
      )
    );
  }

  buttons.push(
    el(
      'button',
      {
        className: 'btn btn-sm',
        attrs: { type: 'button' },
        on: { click: () => runWhatIf(edge.edge_id, 'absent') },
      },
      ['Edge does not exist']
    )
  );

  return el('div', { className: 'whatif-actions' }, buttons);
}

function renderWhatIfComparisonBlock(): HTMLElement | null {
  if (whatIfError) {
    return el('div', { className: 'error-banner', attrs: { role: 'alert' } }, [whatIfError]);
  }
  if (!activeWhatIf) return null;

  const wif = activeWhatIf;
  const resetBtn = el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: { type: 'button' },
      on: {
        click: () => {
          activeWhatIf = null;
          whatIfError = null;
          renderEvidenceInspector(controller.getState());
        },
      },
    },
    ['Reset']
  );

  const renderSummaryColumn = (title: string, res: typeof wif.before) =>
    el('div', { className: 'whatif-col' }, [
      el('strong', {}, [title]),
      el('div', { className: 'whatif-counts tabular' }, [
        `Total: ${res.affected.length} · Will break: ${res.counts.High} · Check these: ${res.counts.Degraded} · Not sure - check: ${res.counts.Uncertain}`,
      ]),
      res.affected.length === 0
        ? el('p', { className: 'verify-note' }, ['No consumers found under the current rules.'])
        : el(
            'ul',
            { className: 'whatif-list mono' },
            res.affected.map((a) => el('li', {}, [`${a.component_id} (${a.label}, ${a.hops}h)`]))
          ),
    ]);

  return el('div', { className: 'whatif-panel', attrs: { 'aria-label': 'Hypothetical what-if comparison' } }, [
    el('div', { className: 'secondary-header' }, [
      el('span', { className: 'whatif-badge' }, [WHAT_IF_HYPOTHETICAL_NOTICE]),
      resetBtn,
    ]),
    el('div', { className: 'whatif-meta mono' }, [
      `Tested ${wif.edge.edge_id} (${wif.edge.provider_id} → ${wif.edge.consumer_id}, ${wif.edge.strength}/${wif.edge.evidence}) as: ${wif.assume}`,
    ]),
    el('div', { className: 'whatif-diff tabular' }, [
      `Changes: added ${wif.diff.added.join(', ') || 'none'}; removed ${wif.diff.removed.join(', ') || 'none'}; relabelled ${
        wif.diff.relabelled.map((r) => `${r.component_id} (${r.from} → ${r.to})`).join(', ') || 'none'
      }; unchanged ${wif.diff.unchanged}.`,
    ]),
    el('div', { className: 'whatif-columns' }, [
      renderSummaryColumn('Current', wif.before),
      renderSummaryColumn('Hypothetical', wif.after),
    ]),
  ]);
}

function renderCycleEdgesSummary(state: WorkbenchState): HTMLElement | null {
  const cycleEdges = state.graph?.edges.filter((e) => e.isCycleReturn) ?? [];
  if (cycleEdges.length === 0) return null;

  return el('div', { className: 'verify-first-block' }, [
    el('h3', {}, ['Cycle edges in subgraph (bounded)']),
    el('p', { className: 'verify-note' }, [
      'These return edges close cycles inside the displayed subgraph without creating traversal loops.',
    ]),
    ...cycleEdges.map((ce) =>
      el('div', { className: 'verify-item mono' }, [
        `${ce.id}: ${ce.source} → ${ce.target} (${ce.contractType}, ${ce.strength}/${ce.evidence})`,
      ])
    ),
  ]);
}

function renderEvidenceInspector(state: WorkbenchState): void {
  const res = state.result;
  if (!res) {
    clearAndAppend(evidenceBodySlot, []);
    return;
  }

  const cycleSummary = renderCycleEdgesSummary(state);
  const whatIfPanel = renderWhatIfComparisonBlock();

  // Case 1: User tapped a specific edge on the graph
  if (state.selectedEdgeId) {
    const edge = edgeMap.get(state.selectedEdgeId);
    if (edge) {
      const prov = componentMap.get(edge.provider_id);
      const cons = componentMap.get(edge.consumer_id);
      const limitedServices = res.affected.filter((a) => a.limiting_edge === edge.edge_id);

      clearAndAppend(evidenceBodySlot, [
        el('div', { className: 'evidence-section' }, [
          el('div', { className: 'service-row-top' }, [
            el('strong', { className: 'mono' }, [`Edge ${edge.edge_id}`]),
            el(
              'button',
              {
                className: 'btn btn-sm',
                attrs: { type: 'button' },
                on: { click: () => controller.selectEdge(null) },
              },
              ['Back to service']
            ),
          ]),
          el('dl', { className: 'kv-grid' }, [
            el('dt', {}, ['Provider']),
            el('dd', {}, [`${edge.provider_id} ${prov?.name ?? ''}`.trim()]),
            el('dt', {}, ['Consumer']),
            el('dd', {}, [`${edge.consumer_id} ${cons?.name ?? ''}`.trim()]),
            el('dt', {}, ['Direction']),
            el('dd', {}, [`${edge.provider_id} → ${edge.consumer_id}`]),
            el('dt', {}, ['Contract']),
            el('dd', {}, [edge.contract_type]),
            el('dt', {}, ['Strength']),
            el('dd', {}, [edge.strength]),
            el('dt', {}, ['Evidence']),
            el('dd', {}, [edge.evidence]),
            el('dt', {}, ['Limits']),
            el('dd', { className: 'tabular' }, [
              limitedServices.length > 0
                ? `${limitedServices.length} affected service(s): ${limitedServices.map((s) => s.component_id).join(', ')}`
                : 'Not the limiting edge for any affected service',
            ]),
          ]),
          isEligibleWhatIfEdge(edge)
            ? el('div', { className: 'verify-first-block' }, [
                el('h3', {}, ['What if (hypothetical comparison)']),
                buildWhatIfControlsForEdge(edge),
              ])
            : null,
          whatIfPanel,
          cycleSummary,
        ]),
      ]);
      return;
    }
  }

  // Case 2: Empty result
  if (res.affected.length === 0) {
    clearAndAppend(evidenceBodySlot, [
      el('div', { className: 'empty-banner' }, [
        el('strong', {}, ['No consumers found under the current rules.']),
        el('p', {}, ['Select a change with downstream impact to inspect hop-by-hop path evidence.']),
      ]),
    ]);
    return;
  }

  // Case 3: Service evidence view
  const ev = state.selectedEvidence;
  if (!ev) {
    clearAndAppend(evidenceBodySlot, [
      el('div', { className: 'evidence-section' }, [
        el('p', { className: 'brand-subtitle' }, [
          'Select any affected service from the list or dependency map to inspect its path and limiting edge.',
        ]),
        whatIfPanel,
        cycleSummary,
      ]),
    ]);
    return;
  }

  const pathList = el('ol', { className: 'path-list' });
  for (const step of ev.pathDetails) {
    pathList.appendChild(
      el(
        'li',
        {
          className: step.isLimiting ? 'path-step path-step-limiting' : 'path-step',
        },
        [
          el('div', { className: 'path-step-header' }, [
            el('span', { className: 'mono' }, [`Hop ${step.hop} · ${step.edge.edge_id}`]),
            step.isLimiting ? el('span', { className: 'limiting-badge' }, ['Limiting edge']) : null,
          ]),
          el('div', { className: 'path-step-route' }, [
            `${step.edge.provider_id} (${step.providerName}) → ${step.edge.consumer_id} (${step.consumerName})`,
          ]),
          el('div', { className: 'path-step-attrs' }, [
            el('span', {}, [`Contract: ${step.edge.contract_type}`]),
            el('span', {}, [`Strength: ${step.edge.strength}`]),
            el('span', {}, [`Evidence: ${step.edge.evidence}`]),
          ]),
          isEligibleWhatIfEdge(step.edge) ? buildWhatIfControlsForEdge(step.edge) : null,
        ]
      )
    );
  }

  const verifyBlock =
    res.verify_first.length > 0
      ? el('div', { className: 'verify-first-block' }, [
          el('h3', {}, ['Verify first (engine sensitivity & what-if)']),
          el('p', { className: 'verify-note' }, [
            'Deterministic count of services whose presence or label changes if each uncertain edge is confirmed or absent. Not a probability.',
          ]),
          ...res.verify_first.map((vf) => {
            const rawEdge = edgeMap.get(vf.edge_id);
            return el('div', { className: 'verify-item' }, [
              el('div', {}, [
                el('strong', { className: 'mono' }, [vf.edge_id]),
                rawEdge
                  ? ` (${rawEdge.provider_id} → ${rawEdge.consumer_id}, ${rawEdge.strength}/${rawEdge.evidence})`
                  : '',
                ` · score ${vf.score} (confirmed changes: ${vf.if_confirmed_changes.join(', ') || 'none'}; absent changes: ${vf.if_absent_changes.join(', ') || 'none'})`,
              ]),
              rawEdge && isEligibleWhatIfEdge(rawEdge) ? buildWhatIfControlsForEdge(rawEdge) : null,
            ]);
          }),
        ])
      : null;

  clearAndAppend(evidenceBodySlot, [
    el('div', { className: 'evidence-section' }, [
      el('div', { className: 'service-row-top' }, [
        el('span', { className: 'service-name-group' }, [
          el('span', { className: 'service-id' }, [ev.service.component_id]),
          el('span', { className: 'service-name' }, [ev.component?.name ?? ev.service.component_id]),
        ]),
        riskPill(ev.service.label),
      ]),
      el('dl', { className: 'kv-grid tabular' }, [
        el('dt', {}, ['Hops']),
        el('dd', {}, [String(ev.service.hops)]),
        el('dt', {}, ['Owner']),
        el('dd', {}, [ev.component?.owner || 'Not listed']),
        el('dt', {}, ['Criticality']),
        el('dd', {}, [ev.component?.criticality || 'Not listed']),
        el('dt', {}, ['Limiting edge']),
        el('dd', { className: 'mono' }, [ev.service.limiting_edge ?? 'None (High)']),
      ]),
      el('div', { className: 'evidence-summary-box' }, [ev.explanation]),
      ev.pathDetails.length > 0 ? pathList : null,
      verifyBlock,
      whatIfPanel,
      cycleSummary,
    ]),
  ]);
}

function renderRulesPanel(state: WorkbenchState): void {
  const { rules, rulesModified } = state;

  const schemaOptions = CONTRACT_TYPES.map((ct) => {
    const checked = rules.schema_incompatible_first_hop_types.includes(ct);
    const input = el('input', {
      attrs: { type: 'checkbox', value: ct },
      on: { change: () => controller.toggleSchemaContractType(ct) },
    });
    input.checked = checked;
    return el('label', { className: 'rule-option' }, [input, ct]);
  });

  const orderRadio1 = el('input', {
    attrs: { type: 'radio', name: 'label-order', value: 'High>Degraded>Uncertain' },
    on: { change: () => controller.setLabelOrder('High>Degraded>Uncertain') },
  });
  orderRadio1.checked = rules.label_order === 'High>Degraded>Uncertain';

  const orderRadio2 = el('input', {
    attrs: { type: 'radio', name: 'label-order', value: 'High>Uncertain>Degraded' },
    on: { change: () => controller.setLabelOrder('High>Uncertain>Degraded') },
  });
  orderRadio2.checked = rules.label_order === 'High>Uncertain>Degraded';

  const rootCheckbox = el('input', {
    attrs: { type: 'checkbox' },
    on: {
      change: (ev) => controller.setRootListedInAffected((ev.target as HTMLInputElement).checked),
    },
  });
  rootCheckbox.checked = rules.root_listed_in_affected;

  clearAndAppend(rulesPanelSlot, [
    el('div', { className: 'secondary-header' }, [
      el('h2', {}, ['Rules & assumptions (re-runs M2 engine)']),
      el(
        'button',
        {
          className: 'btn btn-sm',
          attrs: { type: 'button', ...(rulesModified ? {} : { disabled: 'true' }) },
          on: { click: () => controller.resetRules() },
        },
        ['Reset defaults']
      ),
    ]),
    el('div', { className: 'rules-group' }, [
      el('fieldset', { className: 'rule-fieldset' }, [
        el('legend', {}, ['Label precedence (R5 open question)']),
        el('div', { className: 'rule-options' }, [
          el('label', { className: 'rule-option' }, [orderRadio1, 'High > Degraded > Uncertain (default)']),
          el('label', { className: 'rule-option' }, [orderRadio2, 'High > Uncertain > Degraded']),
        ]),
        el('p', { className: 'rule-hint' }, [
          'Unconfirmed by organizers. Changing this re-runs the engine and affects 4 practice changes (14 labels) on the built-in map.',
        ]),
      ]),
      el('fieldset', { className: 'rule-fieldset' }, [
        el('legend', {}, ['Schema incompatible first-hop types (R2 open question)']),
        el('div', { className: 'rule-options' }, schemaOptions),
        el('p', { className: 'rule-hint' }, [
          'Default: Data only. Adjusting this changes which first-hop edges Schema incompatible reaches.',
        ]),
      ]),
      el('fieldset', { className: 'rule-fieldset' }, [
        el('legend', {}, ['Root service listing (R5 open question)']),
        el('div', { className: 'rule-options' }, [
          el('label', { className: 'rule-option' }, [
            rootCheckbox,
            'Include changed service itself in affected list (default: off)',
          ]),
        ]),
      ]),
    ]),
  ]);
}

function renderBriefPanel(state: WorkbenchState): void {
  const brief = state.brief;
  if (!brief) {
    clearAndAppend(briefPanelSlot, [
      el('div', { className: 'secondary-header' }, [el('h2', {}, ['Coding-agent brief'])]),
      el('p', { className: 'brief-status' }, ['No brief available while the input has an error.']),
    ]);
    return;
  }

  const copyBtn = el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: { type: 'button' },
    },
    ['Copy brief']
  );
  copyBtn.addEventListener('click', () => {
    void copyText(
      formatBriefForCopy(brief.text, activeSession),
      copyBtn,
      'Copy brief',
      'coding-agent brief'
    );
  });

  clearAndAppend(briefPanelSlot, [
    el('div', { className: 'secondary-header' }, [
      el('h2', {}, ['Coding-agent brief']),
      el('span', { className: 'meta-pill mono' }, [`Map: ${activeSession.id}`]),
      copyBtn,
    ]),
    el('p', { className: 'brief-status' }, [brief.statusNote]),
    el('pre', { className: 'brief-pre', id: 'agent-brief-text' }, [brief.text]),
  ]);
}

function executeBatchInWeb(text: string): void {
  batchError = null;
  batchResults = null;
  batchStatusNote = '';

  const parsed = parseBatchInput(text);
  const fatal = parsed.errors.filter((e) => e.index === 0);
  if (fatal.length > 0) {
    batchError = fatal.map((e) => e.message).join('; ');
    renderBatchPanel(controller.getState());
    return;
  }

  const rules = controller.getState().rules;
  const results = runBatch(activeSession.snapshot, parsed.rows, rules);
  batchResults = results;
  const okCount = results.filter((r) => r.ok).length;
  const errCount = results.length - okCount;
  batchStatusNote = `${results.length} rows (${parsed.format.toUpperCase()}): ${okCount} ok, ${errCount} errors.`;
  renderBatchPanel(controller.getState());
}

function renderBatchPanel(state: WorkbenchState): void {
  const wasOpen =
    (document.getElementById('batch-details') as HTMLDetailsElement | null)?.open ?? false;

  const textarea = el('textarea', {
    id: 'batch-input-textarea',
    className: 'batch-textarea mono',
    attrs: {
      rows: '5',
      placeholder:
        'Paste CSV (header: component_id,change_type,change_id,urgency) or JSON array of { component_id, change_type }...',
      'aria-label': 'Batch change input',
    },
    on: {
      input: (ev) => {
        batchInputText = (ev.target as HTMLTextAreaElement).value;
      },
    },
  });
  textarea.value = batchInputText;

  const batchFileInput = el('input', {
    id: 'batch-file-input',
    className: 'sr-only',
    attrs: {
      type: 'file',
      accept: '.csv,.json,text/csv,application/json',
      'aria-label': 'Choose batch CSV or JSON file',
    },
    on: {
      change: () => {
        const f = batchFileInput.files?.[0];
        batchFileInput.value = '';
        if (!f) return;
        const sizeErr = checkFileSizeBeforeRead(f.name, f.size, BATCH_MAX_BYTES);
        if (sizeErr) {
          batchError = sizeErr;
          batchResults = null;
          renderBatchPanel(controller.getState());
          return;
        }
        void f.text().then((txt) => {
          batchInputText = txt;
          executeBatchInWeb(txt);
        });
      },
    },
  });

  const formatSelect = el('select', {
    id: 'batch-copy-format',
    attrs: { 'aria-label': 'Batch copy format' },
    on: {
      change: (ev) => {
        batchCopyFormat = (ev.target as HTMLSelectElement).value as BatchFormat;
      },
    },
  }, [
    el('option', { attrs: { value: 'csv' } }, ['CSV']),
    el('option', { attrs: { value: 'json' } }, ['JSON']),
  ]);
  formatSelect.value = batchCopyFormat;

  const getExportText = (format: BatchFormat) =>
    exportPairs(activeSession.snapshot, batchResults ?? [], format, {
      snapshot_id: activeSession.id,
      map_label: activeSession.source.label,
      rules: state.rules,
    });

  const copyBtn = el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: {
        type: 'button',
        ...(batchResults ? {} : { disabled: 'true' }),
      },
    },
    ['Copy']
  );
  copyBtn.addEventListener('click', () => {
    if (!batchResults) return;
    void copyText(
      getExportText(batchCopyFormat),
      copyBtn,
      'Copy',
      `batch ${batchCopyFormat.toUpperCase()} export`
    );
  });

  const exportBar = el('div', { className: 'batch-actions' }, [
    el(
      'button',
      {
        className: 'btn btn-sm',
        attrs: { type: 'button', ...(batchResults ? {} : { disabled: 'true' }) },
        on: {
          click: () => {
            if (!batchResults) return;
            downloadTextFile(
              `${activeSession.id}-batch.csv`,
              getExportText('csv'),
              'text/csv;charset=utf-8'
            );
          },
        },
      },
      ['Download CSV']
    ),
    el(
      'button',
      {
        className: 'btn btn-sm',
        attrs: { type: 'button', ...(batchResults ? {} : { disabled: 'true' }) },
        on: {
          click: () => {
            if (!batchResults) return;
            downloadTextFile(
              `${activeSession.id}-batch.json`,
              getExportText('json'),
              'application/json;charset=utf-8'
            );
          },
        },
      },
      ['Download JSON']
    ),
    formatSelect,
    copyBtn,
  ]);

  const tableNode =
    batchResults && batchResults.length > 0
      ? el('div', { className: 'table-scroll' }, [
          el('table', { className: 'batch-table tabular' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', {}, ['Row']),
                el('th', {}, ['Change']),
                el('th', {}, ['Will break']),
                el('th', {}, ['Check these']),
                el('th', {}, ['Not sure - check']),
                el('th', {}, ['Status']),
              ]),
            ]),
            el(
              'tbody',
              {},
              batchResults.map((r) =>
                el('tr', {}, [
                  el('td', { className: 'mono' }, [String(r.index)]),
                  el('td', {}, [
                    `${r.change.change_id ? `${r.change.change_id} · ` : ''}${r.change.component_id} (${r.change.change_type})`,
                  ]),
                  el('td', {}, [r.ok ? String(r.result.counts.High) : '—']),
                  el('td', {}, [r.ok ? String(r.result.counts.Degraded) : '—']),
                  el('td', {}, [r.ok ? String(r.result.counts.Uncertain) : '—']),
                  el('td', {}, [
                    r.ok
                      ? r.result.affected.length === 0
                        ? EMPTY_CONSUMERS_WARNING
                        : `${r.result.affected.length} affected`
                      : `Error: ${r.error}`,
                  ]),
                ])
              )
            ),
          ]),
        ])
      : null;

  const details = el(
    'details',
    {
      id: 'batch-details',
      className: 'collapsible-panel',
      ...(wasOpen ? { attrs: { open: 'true' } } : {}),
    },
    [
      el('summary', { className: 'collapsible-summary' }, [
        el('span', {}, ['Batch analysis & export (CSV / JSON parity)']),
        el('span', { className: 'meta-pill' }, [
          batchResults ? batchStatusNote : 'Up to 1,000 rows',
        ]),
      ]),
      el('div', { className: 'collapsible-body' }, [
        el('p', { className: 'rule-hint' }, [
          'Runs every row locally against the active map and current rule settings. Uses the same exporter as the CLI.',
        ]),
        textarea,
        el('div', { className: 'batch-actions' }, [
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button' },
              on: { click: () => executeBatchInWeb(batchInputText) },
            },
            ['Run batch']
          ),
          batchFileInput,
          el(
            'button',
            {
              className: 'btn btn-sm',
              attrs: { type: 'button' },
              on: { click: () => batchFileInput.click() },
            },
            ['Load CSV/JSON file']
          ),
          el(
            'button',
            {
              className: 'btn btn-sm',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  batchInputText = '';
                  batchResults = null;
                  batchError = null;
                  batchStatusNote = '';
                  renderBatchPanel(controller.getState());
                },
              },
            },
            ['Clear']
          ),
        ]),
        batchError
          ? el('div', { className: 'error-banner', attrs: { role: 'alert' } }, [batchError])
          : null,
        exportBar,
        el('p', { className: 'rule-hint' }, [BATCH_FORMAT_NOTE]),
        tableNode,
      ]),
    ]
  );

  clearAndAppend(batchPanelSlot, [details]);
}

function renderOwnerPanel(state: WorkbenchState): void {
  const wasOpen =
    (document.getElementById('owner-checks-details') as HTMLDetailsElement | null)?.open ?? false;

  const planText = state.result
    ? formatOwnerPlan(buildOwnerPlan(activeSession.snapshot, state.result))
    : '';

  const copyBtn = el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: {
        type: 'button',
        ...(state.result ? {} : { disabled: 'true' }),
      },
    },
    ['Copy owner checks']
  );
  copyBtn.addEventListener('click', () => {
    if (!state.result) return;
    void copyText(
      formatExportTextWithMap(planText, activeSession, false),
      copyBtn,
      'Copy owner checks',
      'owner checks'
    );
  });

  const downloadBtn = el(
    'button',
    {
      className: 'btn btn-sm',
      attrs: {
        type: 'button',
        ...(state.result ? {} : { disabled: 'true' }),
      },
      on: {
        click: () => {
          if (!state.result) return;
          const changeSlug = state.result.change.change_id ?? state.result.change.component_id;
          downloadTextFile(
            `${activeSession.id}-${changeSlug}-owner-checks.md`,
            formatExportTextWithMap(planText, activeSession, false),
            'text/markdown;charset=utf-8'
          );
        },
      },
    },
    ['Download (.md)']
  );

  const details = el(
    'details',
    {
      id: 'owner-checks-details',
      className: 'collapsible-panel',
      ...(wasOpen ? { attrs: { open: 'true' } } : {}),
    },
    [
      el('summary', { className: 'collapsible-summary' }, [
        el('span', {}, ['Owner checks (contract verification questions)']),
        el('span', { className: 'meta-pill mono' }, [`Map: ${activeSession.id}`]),
      ]),
      el('div', { className: 'collapsible-body' }, [
        el('div', { className: 'batch-actions' }, [copyBtn, downloadBtn]),
        state.result
          ? el('pre', { className: 'brief-pre', id: 'owner-checks-pre' }, [planText])
          : el('p', { className: 'brief-status' }, [
              'No owner checks available while the input has an error.',
            ]),
      ]),
    ]
  );

  clearAndAppend(ownerPanelSlot, [details]);
}

function renderAll(state: WorkbenchState): void {
  const sig = state.result
    ? JSON.stringify({
        id: activeSession.id,
        change: state.result.change,
        rules: state.result.rules,
      })
    : `${activeSession.id}:error`;
  if (sig !== lastChangeRuleSignature) {
    lastChangeRuleSignature = sig;
    activeWhatIf = null;
    whatIfError = null;
  }

  renderHeaderMeta(state);
  renderMapBar();
  renderMapSwitchBanner();
  renderMapError();
  renderFooter();
  renderControlBar(state);
  renderError(state);
  renderOverview(state);
  renderAffectedServices(state);
  renderEvidenceInspector(state);
  renderRulesPanel(state);
  renderBriefPanel(state);
  renderBatchPanel(state);
  renderOwnerPanel(state);

  graphCycleBadge.textContent = state.graph?.hasCycleEdges
    ? 'Cycle detected & bounded'
    : 'Acyclic subgraph';
  graphCycleBadge.style.display = state.graph ? 'inline-flex' : 'none';

  graphView.render(state.graph, state.result, state.selectedServiceId, state.selectedEdgeId);
}

/**
 * Atomically mounts a new ServiceMapSession, rebuilding lookups, controller, and graph.
 */
export function mountWorkbench(session: ServiceMapSession): void {
  if (unsubscribeController) {
    unsubscribeController();
    unsubscribeController = null;
  }
  graphView.destroy();

  activeSession = session;
  activeWhatIf = null;
  whatIfError = null;
  lastChangeRuleSignature = '';
  batchResults = null;
  batchError = null;
  batchStatusNote = '';

  componentMap = new Map(session.snapshot.components.map((c) => [c.component_id, c]));
  edgeMap = new Map(session.snapshot.dependencies.map((d) => [d.edge_id, d]));

  controller = new WorkbenchController({
    snapshot: session.snapshot,
    initialChangeId: 'CH009',
    briefGenerator: generateBrief,
    ch009FixtureBrief,
    session,
    builtInReference: BUILT_IN_REFERENCE,
  });

  unsubscribeController = controller.subscribe(renderAll);
  renderAll(controller.getState());
}

setupDragAndDrop();
mountWorkbench(activeSession);
setActiveMode('code');
void detectServerCapabilities().then((cap) => {
  codeView.setCapabilities(cap);
  const params = new URLSearchParams(window.location.search);
  if (params.get('mode') === 'code') setActiveMode('code');
  const shareId = params.get('share');
  if (shareId !== null) {
    setActiveMode('code');
    if (cap.served && cap.share === true) void codeView.loadSharedMap(shareId);
    else codeView.showShareUnavailable();
  }
});
