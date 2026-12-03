import { clearAndAppend, el } from './dom.js';
import {
  requestCancelScan,
  isHostedMode,
  requestGitHubScan,
  requestLocalScan,
  type CapabilitiesResult,
  type ValidatedServerEnvelope,
} from './serverClient.js';

export type ScanPanelTab = 'github' | 'local' | 'file';

export type ScanRequestSpec =
  | { kind: 'github'; url: string; label: string }
  | { kind: 'local'; rootId: string; subpath: string; label: string };

export interface ScanPanelCallbacks {
  onTriggerLoadFile: () => void;
  onScanStart?: () => void;
  onScanComplete: (
    envelope: ValidatedServerEnvelope,
    spec: ScanRequestSpec,
    shareId?: string,
    shareExpiresAt?: string
  ) => void;
  onScanError: (headline: string, lines: string[]) => void;
  onAnnounce: (message: string) => void;
  onDownloadGraph: () => void;
}

export const STATIC_SERVER_NEEDED_TEXT =
  'Needs the local companion server: run npm run serve.';

/**
 * Computes human-readable age from browser clock + graph scan timestamp, without any remote check.
 */
export function formatScanAge(
  scannedAtIso: string,
  nowMs: number = Date.now(),
  pageOpenedAtMs: number = nowMs
): { ageText: string; unverifiedStale: boolean } {
  const scannedMs = Date.parse(scannedAtIso);
  if (Number.isNaN(scannedMs)) {
    return { ageText: 'scanned time unknown', unverifiedStale: true };
  }
  const diffMs = Math.max(0, nowMs - scannedMs);
  const mins = Math.floor(diffMs / 60_000);
  const hours = Math.floor(diffMs / 3_600_000);
  const days = Math.floor(diffMs / 86_400_000);

  let ageText: string;
  if (mins < 1) ageText = 'scanned just now';
  else if (mins === 1) ageText = 'scanned 1 minute ago';
  else if (hours < 1) ageText = `scanned ${mins} minutes ago`;
  else if (hours === 1) ageText = 'scanned 1 hour ago';
  else if (hours < 24) ageText = `scanned ${hours} hours ago`;
  else if (days === 1) ageText = 'scanned 1 day ago';
  else ageText = `scanned ${days} days ago`;

  const unverifiedStale =
    diffMs > 24 * 3_600_000 || nowMs - pageOpenedAtMs > 24 * 3_600_000;

  return { ageText, unverifiedStale };
}

export class CodeScanPanel {
  readonly rootEl: HTMLElement;
  private readonly callbacks: ScanPanelCallbacks;
  private readonly pageOpenedAtMs = Date.now();

  private capabilities: CapabilitiesResult = { served: false };
  private activeTab: ScanPanelTab = 'github';
  private githubUrlInput = '';
  private selectedRootId = '';
  private subpathInput = '';
  private isScanning = false;
  private scanAbort: AbortController | null = null;
  private lastSpec: ScanRequestSpec | null = null;
  private statusNote = '';
  private shareUrl: string | null = null;
  private shareExpiresAt = '';
  private activeScannedAt: string | null = null;
  private activeIsServerSession = false;

  constructor(callbacks: ScanPanelCallbacks) {
    this.callbacks = callbacks;
    this.rootEl = el('section', {
      id: 'code-scan-panel',
      className: 'code-scan-panel',
      attrs: { 'aria-label': 'Codebase scan sources' },
    });
    this.render();
  }

  setCapabilities(cap: CapabilitiesResult): void {
    this.capabilities = cap;
    if (cap.served && cap.local_roots.length > 0 && !this.selectedRootId) {
      this.selectedRootId = cap.local_roots[0].id;
    }
    this.render();
  }

  setSessionContext(opts: {
    scannedAt: string;
    isServerSession: boolean;
    unchanged?: boolean;
  }): void {
    this.activeScannedAt = opts.scannedAt;
    this.activeIsServerSession = opts.isServerSession;
    this.statusNote = opts.unchanged ? 'No change since the last scan.' : '';
    if (!opts.isServerSession) {
      this.lastSpec = null;
    }
    this.render();
  }

  /** Shows a copyable read-only link for a saved public scan, or clears it with null. */
  setShareLink(id: string | null, expiresAt = ''): void {
    this.shareUrl =
      id && typeof window !== 'undefined' ? `${window.location.origin}/app/?share=${encodeURIComponent(id)}` : null;
    this.shareExpiresAt = expiresAt;
    this.render();
  }

  private async runScan(spec: ScanRequestSpec): Promise<void> {
    if (this.isScanning || !this.capabilities.served) return;

    this.isScanning = true;
    this.statusNote = '';
    this.shareUrl = null;
    const abort = new AbortController();
    this.scanAbort = abort;
    this.callbacks.onScanStart?.();
    this.callbacks.onAnnounce('Scanning codebase, up to 90 seconds.');
    this.render();

    try {
      const outcome =
        spec.kind === 'github'
          ? await requestGitHubScan(spec.url, abort.signal)
          : await requestLocalScan(spec.rootId, spec.subpath, abort.signal);

      if (!outcome.ok) {
        this.isScanning = false;
        this.scanAbort = null;
        this.render();
        this.callbacks.onScanError('Scan failed.', [outcome.message]);
        this.callbacks.onAnnounce(`Scan failed: ${outcome.message}`);
        return;
      }

      this.lastSpec = spec;
      this.isScanning = false;
      this.scanAbort = null;
      this.callbacks.onScanComplete(
        {
          graph: outcome.graph,
          notices: outcome.notices,
          incomplete: outcome.incomplete,
        },
        spec,
        outcome.shareId,
        outcome.shareExpiresAt
      );
      this.render();
    } catch (err: unknown) {
      this.isScanning = false;
      this.scanAbort = null;
      this.render();
      const msg = err instanceof Error ? err.message : 'Scan failed unexpectedly.';
      this.callbacks.onScanError('Scan failed.', [msg]);
    }
  }

  private cancelActiveScan(): void {
    if (!this.isScanning) return;
    this.scanAbort?.abort();
    void requestCancelScan();
    this.callbacks.onAnnounce('Cancelling scan.');
  }

  render(): void {
    const served = this.capabilities.served;
    const githubAllowed = served && this.capabilities.github;
    const localRoots = served ? this.capabilities.local_roots : [];

    const tabs: Array<{ id: ScanPanelTab; label: string }> = [
      { id: 'github', label: 'GitHub URL' },
      { id: 'local', label: 'Local folder' },
      { id: 'file', label: 'Load file' },
    ];

    const tabBar = el(
      'div',
      {
        className: 'segmented code-scan-tabs',
        attrs: { role: 'tablist', 'aria-label': 'Codebase source' },
      },
      tabs.map((t) =>
        el(
          'button',
          {
            id: `scan-tab-${t.id}`,
            attrs: {
              type: 'button',
              role: 'tab',
              'aria-selected': String(this.activeTab === t.id),
            },
            on: {
              click: () => {
                this.activeTab = t.id;
                this.render();
              },
            },
          },
          [t.label]
        )
      )
    );

    const utilityRow = el('div', { className: 'code-scan-utilities' }, [
      this.activeIsServerSession && this.lastSpec
        ? el(
            'button',
            {
              id: 'code-rescan-btn',
              className: 'btn btn-sm',
              attrs: {
                type: 'button',
                ...(this.isScanning ? { disabled: 'true' } : {}),
              },
              on: {
                click: () => {
                  if (this.lastSpec) void this.runScan(this.lastSpec);
                },
              },
            },
            ['Rescan']
          )
        : null,
      el(
        'button',
        {
          id: 'code-download-graph-btn',
          className: 'btn btn-sm',
          attrs: {
            type: 'button',
            ...(this.isScanning ? { disabled: 'true' } : {}),
          },
          on: {
            click: () => this.callbacks.onDownloadGraph(),
          },
        },
        ['Download codegraph.json']
      ),
    ]);

    let bodyEl: HTMLElement;
    if (this.activeTab === 'github') {
      const urlInput = el('input', {
        id: 'github-url-input',
        className: 'code-scan-input mono',
        attrs: {
          type: 'url',
          placeholder: 'github.com/owner/repo or .../tree/ref',
          'aria-label': 'Public GitHub repository URL',
          value: this.githubUrlInput,
          ...(!githubAllowed || this.isScanning ? { disabled: 'true' } : {}),
        },
        on: {
          input: (ev) => {
            this.githubUrlInput = (ev.target as HTMLInputElement).value;
          },
        },
      });

      const scanBtn = el(
        'button',
        {
          id: 'scan-github-btn',
          className: 'btn btn-primary btn-sm',
          attrs: {
            type: 'button',
            ...(!githubAllowed || this.isScanning ? { disabled: 'true' } : {}),
          },
          on: {
            click: () => {
              const url = this.githubUrlInput.trim();
              if (!url) {
                this.callbacks.onScanError('Enter a GitHub URL.', [
                  'Example: github.com/owner/repo (with https: scheme)',
                ]);
                return;
              }
              const ghIdx = url.indexOf('github.com/');
              const shortLabel = (ghIdx >= 0 ? url.slice(ghIdx + 'github.com/'.length) : url).replace(
                /\/+$/,
                ''
              );
              void this.runScan({
                kind: 'github',
                url,
                label: shortLabel,
              });
            },
          },
        },
        ['Scan GitHub URL']
      );

      bodyEl = el('div', { className: 'code-scan-tab-body', attrs: { role: 'tabpanel' } }, [
        !served
          ? el('p', { id: 'static-github-notice', className: 'code-scan-disabled-note' }, [
              STATIC_SERVER_NEEDED_TEXT,
            ])
          : !githubAllowed
            ? el('p', { className: 'code-scan-disabled-note' }, [
                isHostedMode()
                  ? 'Public scanning is switched off on this deployment. Run the workbench locally to scan a repository.'
                  : 'GitHub URL scanning is disabled on this server (--no-github).',
              ])
            : null,
        el('div', { className: 'code-scan-form-row' }, [urlInput, scanBtn]),
        el('p', { className: 'code-scan-privacy' }, [
          'Only public repositories. The server downloads the archive; nothing is installed or run. Accepted: HTTPS github.com/<owner>/<repo> or .../tree/<ref>.',
        ]),
      ]);
    } else if (this.activeTab === 'local') {
      const rootSelect = el('select', {
        id: 'local-root-select',
        className: 'code-compact-select',
        attrs: {
          'aria-label': 'Allowed root folder',
          ...(!served || localRoots.length === 0 || this.isScanning ? { disabled: 'true' } : {}),
        },
        on: {
          change: (ev) => {
            this.selectedRootId = (ev.target as HTMLSelectElement).value;
          },
        },
      });

      if (localRoots.length === 0) {
        rootSelect.appendChild(
          el('option', { attrs: { value: '' } }, ['(no allowed folder configured)'])
        );
      } else {
        for (const r of localRoots) {
          const opt = el('option', { attrs: { value: r.id } }, [r.label]);
          if (r.id === this.selectedRootId) opt.selected = true;
          rootSelect.appendChild(opt);
        }
      }

      const subInput = el('input', {
        id: 'local-subpath-input',
        className: 'code-scan-input mono',
        attrs: {
          type: 'text',
          placeholder: 'Optional subfolder (e.g. packages/web)',
          'aria-label': 'Optional subfolder relative path',
          value: this.subpathInput,
          ...(!served || localRoots.length === 0 || this.isScanning ? { disabled: 'true' } : {}),
        },
        on: {
          input: (ev) => {
            this.subpathInput = (ev.target as HTMLInputElement).value;
          },
        },
      });

      const scanBtn = el(
        'button',
        {
          id: 'scan-local-btn',
          className: 'btn btn-primary btn-sm',
          attrs: {
            type: 'button',
            ...(!served || localRoots.length === 0 || this.isScanning ? { disabled: 'true' } : {}),
          },
          on: {
            click: () => {
              const root = localRoots.find((r) => r.id === this.selectedRootId) ?? localRoots[0];
              if (!root) return;
              const sub = this.subpathInput.trim();
              const label = sub ? `Folder: ${root.label}/${sub}` : `Folder: ${root.label}`;
              void this.runScan({
                kind: 'local',
                rootId: root.id,
                subpath: sub,
                label,
              });
            },
          },
        },
        ['Scan folder']
      );

      bodyEl = el('div', { className: 'code-scan-tab-body', attrs: { role: 'tabpanel' } }, [
        !served
          ? el('p', { id: 'static-local-notice', className: 'code-scan-disabled-note' }, [
              STATIC_SERVER_NEEDED_TEXT,
            ])
          : localRoots.length === 0
            ? el('p', { className: 'code-scan-disabled-note' }, [
                isHostedMode()
                  ? 'Folder scans only run on your own computer: use npm run serve -- --allow-root <dir>. This website cannot read local folders.'
                  : 'No local folder is allow-listed yet. Restart with npm run serve -- --allow-root <dir>.',
              ])
            : null,
        el('div', { className: 'code-scan-form-row' }, [rootSelect, subInput, scanBtn]),
        el('p', { className: 'code-scan-privacy' }, [
          'Folders are read on this computer by the local server; nothing is uploaded anywhere.',
        ]),
      ]);
    } else {
      bodyEl = el('div', { className: 'code-scan-tab-body', attrs: { role: 'tabpanel' } }, [
        el('div', { className: 'code-scan-form-row' }, [
          el(
            'button',
            {
              id: 'scan-panel-load-file-btn',
              className: 'btn btn-primary btn-sm',
              attrs: {
                type: 'button',
                ...(this.isScanning ? { disabled: 'true' } : {}),
              },
              on: {
                click: () => this.callbacks.onTriggerLoadFile(),
              },
            },
            ['Load codegraph.json']
          ),
        ]),
        el('p', { className: 'code-scan-privacy' }, [
          'Load a codegraph.json produced by npm run scan or by the MCP server. Files are read in your browser and never uploaded.',
        ]),
      ]);
    }

    const progressEl = this.isScanning
      ? el('div', { id: 'code-scan-progress', className: 'code-scan-progress', attrs: { role: 'status' } }, [
          el('span', {}, ['Scanning... up to 90 seconds']),
          el(
            'button',
            {
              id: 'code-scan-cancel-btn',
              className: 'btn btn-sm',
              attrs: { type: 'button' },
              on: { click: () => this.cancelActiveScan() },
            },
            ['Cancel']
          ),
        ])
      : null;

    let agePill: HTMLElement | null = null;
    if (this.activeIsServerSession && this.activeScannedAt) {
      const age = formatScanAge(this.activeScannedAt, Date.now(), this.pageOpenedAtMs);
      agePill = el(
        'span',
        {
          id: 'code-scan-age',
          className: age.unverifiedStale ? 'meta-pill meta-pill-warn' : 'meta-pill',
        },
        [
          age.unverifiedStale
            ? `${age.ageText} · freshness not verified; press Rescan to check`
            : age.ageText,
        ]
      );
    }

    const statusEl = this.statusNote
      ? el('span', { id: 'code-scan-status-note', className: 'meta-pill' }, [this.statusNote])
      : null;

    clearAndAppend(this.rootEl, [
      el('div', { className: 'code-scan-header' }, [
        tabBar,
        el('div', { className: 'code-scan-right-controls' }, [agePill, statusEl, utilityRow]),
      ]),
      progressEl,
      this.renderShareRow(),
      bodyEl,
    ]);
  }

  private renderShareRow(): HTMLElement | null {
    const url = this.shareUrl;
    if (!url) return null;
    let when = '';
    const t = Date.parse(this.shareExpiresAt);
    if (Number.isFinite(t)) when = ` until ${new Date(t).toISOString().slice(0, 10)}`;
    const input = el('input', {
      id: 'share-link-input',
      className: 'code-scan-input mono',
      attrs: { type: 'text', readonly: 'true', value: url, 'aria-label': 'Share link' },
    }) as HTMLInputElement;
    const status = el('span', { id: 'share-link-status', className: 'meta-pill', attrs: { role: 'status' } }, []);
    return el('div', { id: 'share-link-row', className: 'code-scan-form-row' }, [
      el('span', { className: 'code-scan-privacy' }, [
        `Anyone with this link can view this map${when}. It shows the scan result only, never your files.`,
      ]),
      input,
      el(
        'button',
        {
          id: 'share-link-copy',
          className: 'btn',
          attrs: { type: 'button' },
          on: {
            click: () => {
              input.select();
              const done = () => status.replaceChildren('Copied');
              if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                navigator.clipboard.writeText(url).then(done, () => status.replaceChildren('Press Ctrl+C to copy'));
              } else {
                status.replaceChildren('Press Ctrl+C to copy');
              }
            },
          },
        },
        ['Copy link']
      ),
      status,
    ]);
  }
}
