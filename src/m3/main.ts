import './styles.css';
import {
  formatMapHeaderChip,
} from '../core/mapSession.js';
import { CodebaseModeView } from './codeMode.js';
import { parseAndValidateUploadedCodeGraph } from './codeGraphModel.js';
import { clearAndAppend, el } from './dom.js';
import { HelpDialog } from './helpDialog.js';
import { detectServerCapabilities } from './serverClient.js';

const appRoot = document.getElementById('app');
if (!appRoot) {
  throw new Error('Missing #app mount root');
}

const headerMetaSlot = el('div', { className: 'header-meta' });
const mapErrorSlot = el('div', { className: 'map-error-slot' });
const liveAnnouncementSlot = el('div', {
  className: 'sr-only',
  attrs: { 'aria-live': 'polite', 'aria-atomic': 'true' },
});
const helpDialogSlot = el('div', { className: 'help-dialog-slot' });
const helpDialog = new HelpDialog(helpDialogSlot);

let mapLoadError: { headline: string; lines: string[] } | null = null;
let shouldFocusMapError = false;

function downloadTextFile(fileName: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function copyText(
  text: string,
  button: HTMLButtonElement,
  restoreLabel: string,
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
      area.remove();
    }
  }
  button.textContent = copied ? 'Copied' : 'Copy failed';
  setTimeout(() => {
    button.textContent = restoreLabel;
  }, 1500);
}

function renderMapError(): void {
  if (!mapLoadError) {
    clearAndAppend(mapErrorSlot, []);
    return;
  }
  const dismiss = () => {
    mapLoadError = null;
    renderMapError();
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
          if ((ev as KeyboardEvent).key === 'Escape') dismiss();
        },
      },
    },
    [
      el('div', { className: 'error-banner-head' }, [
        el('strong', {}, [mapLoadError.headline]),
        closeBtn,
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

function updateHeaderMeta(): void {
  clearAndAppend(headerMetaSlot, [
    el('span', { className: 'meta-pill' }, [formatMapHeaderChip(codeView.getSession())]),
  ]);
}

const mapInputFileEl = el('input', {
  attrs: { type: 'file', accept: '.json,application/json', hidden: 'true' },
}) as HTMLInputElement;

mapInputFileEl.addEventListener('change', () => {
  const file = mapInputFileEl.files?.[0];
  mapInputFileEl.value = '';
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const outcome = parseAndValidateUploadedCodeGraph(
      file.name,
      file.size,
      String(reader.result ?? '')
    );
    if (!outcome.ok) {
      mapLoadError = { headline: outcome.headline, lines: outcome.lines };
      shouldFocusMapError = true;
      renderMapError();
      return;
    }
    mapLoadError = null;
    renderMapError();
    codeView.mountSession(outcome.session);
    liveAnnouncementSlot.textContent = `Loaded codegraph ${outcome.session.graph.graph_id} from ${file.name}.`;
  };
  reader.onerror = () => {
    mapLoadError = { headline: 'Could not read that file.', lines: [file.name] };
    shouldFocusMapError = true;
    renderMapError();
  };
  reader.readAsText(file);
});

const codeView = new CodebaseModeView({
  onCopyText: (text, button, restoreLabel) => copyText(text, button, restoreLabel),
  onAnnounce: (msg) => {
    liveAnnouncementSlot.textContent = msg;
  },
  onSessionChanged: () => {
    updateHeaderMeta();
  },
  onTriggerLoadFile: () => {
    mapInputFileEl.click();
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

const helpBtn = el(
  'button',
  {
    className: 'btn btn-sm',
    attrs: { type: 'button', 'aria-label': 'Open help and limits' },
    on: { click: () => helpDialog.open(helpBtn) },
  },
  ['Help & limits']
);

const header = el('header', { className: 'app-header' }, [
  el('div', { className: 'brand-group' }, [
    el('a', { className: 'brand-home', attrs: { href: '/' } }, [
      el('h1', { className: 'brand-title' }, ['faultgraph']),
    ]),
    el('span', { className: 'brand-subtitle' }, ['Codebase map workbench']),
  ]),
  el('ol', { className: 'flow-steps', attrs: { 'aria-label': 'How it works' } }, [
    el('li', {}, [el('b', {}, ['1']), ' Load code']),
    el('li', {}, [el('b', {}, ['2']), ' Pick a file']),
    el('li', {}, [el('b', {}, ['3']), ' See what moves']),
  ]),
  el('div', { className: 'header-right' }, [headerMetaSlot, helpBtn]),
]);

const footer = el('footer', { className: 'app-footer' }, [
  el('p', {}, [
    'Read-only: Faultgraph never runs, installs or uploads the code it reads. ',
    el('a', { attrs: { href: '/' } }, ['About']),
    ' · ',
    el('a', { attrs: { href: '/docs' } }, ['Docs']),
    ' · ',
    el('a', { attrs: { href: 'https://github.com/cynox-66/faultgraph' } }, ['GitHub']),
  ]),
]);

const dropOverlay = el('div', {
  className: 'drop-overlay',
  attrs: { hidden: 'true', 'aria-hidden': 'true' },
}, ['Drop one .codegraph.json file to load it in your browser']);

function setupDragAndDrop(): void {
  let depth = 0;
  const hasFiles = (ev: DragEvent) =>
    Array.from(ev.dataTransfer?.types ?? []).includes('Files');
  window.addEventListener('dragenter', (ev) => {
    if (!hasFiles(ev)) return;
    depth += 1;
    dropOverlay.removeAttribute('hidden');
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) dropOverlay.setAttribute('hidden', 'true');
  });
  window.addEventListener('dragover', (ev) => {
    if (hasFiles(ev)) ev.preventDefault();
  });
  window.addEventListener('drop', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth = 0;
    dropOverlay.setAttribute('hidden', 'true');
    const file = ev.dataTransfer?.files?.[0];
    if (!file) return;
    const dt = new DataTransfer();
    dt.items.add(file);
    mapInputFileEl.files = dt.files;
    mapInputFileEl.dispatchEvent(new Event('change'));
  });
}

appRoot.append(
  header,
  mapErrorSlot,
  liveAnnouncementSlot,
  codeView.rootEl,
  helpDialogSlot,
  footer,
  mapInputFileEl,
  dropOverlay
);

setupDragAndDrop();
codeView.setVisible(true);
updateHeaderMeta();

void detectServerCapabilities().then((cap) => {
  codeView.setCapabilities(cap);
  const params = new URLSearchParams(window.location.search);
  const shareId = params.get('share');
  if (shareId !== null) {
    if (cap.served && cap.share === true) void codeView.loadSharedMap(shareId);
    else codeView.showShareUnavailable();
  }
});
