import { CODE_DISCLAIMER_LINE, CODE_NOT_FOLLOWED_LINE } from '../code/analyze.js';
import { clearAndAppend, el } from './dom.js';
import { STATIC_SERVER_NEEDED_TEXT } from './scanPanel.js';

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = container.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  );
  return [...nodes].filter((n) => !n.hasAttribute('hidden'));
}

export class HelpDialog {
  private readonly hostSlot: HTMLElement;
  private isOpen = false;
  private returnFocusTo: HTMLElement | null = null;

  constructor(hostSlot: HTMLElement) {
    this.hostSlot = hostSlot;
  }

  open(triggerEl?: HTMLElement | null): void {
    this.returnFocusTo = triggerEl ?? (document.activeElement as HTMLElement | null);
    this.isOpen = true;
    this.render();
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    clearAndAppend(this.hostSlot, []);
    this.returnFocusTo?.focus();
    this.returnFocusTo = null;
  }

  private render(): void {
    if (!this.isOpen) {
      clearAndAppend(this.hostSlot, []);
      return;
    }

    const closeBtn = el(
      'button',
      {
        id: 'help-dialog-close-btn',
        className: 'btn btn-sm',
        attrs: { type: 'button', 'aria-label': 'Close Help and limits dialog' },
        on: { click: () => this.close() },
      },
      ['Close']
    );

    const dialog = el(
      'div',
      {
        id: 'help-limits-dialog',
        className: 'help-dialog',
        attrs: {
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'help-dialog-title',
        },
        on: {
          keydown: (ev) => {
            const ke = ev as KeyboardEvent;
            if (ke.key === 'Escape') {
              ke.preventDefault();
              this.close();
              return;
            }
            if (ke.key === 'Tab') {
              const focusables = getFocusableElements(dialog);
              if (focusables.length === 0) return;
              const first = focusables[0];
              const last = focusables[focusables.length - 1];
              if (ke.shiftKey && document.activeElement === first) {
                ke.preventDefault();
                last.focus();
              } else if (!ke.shiftKey && document.activeElement === last) {
                ke.preventDefault();
                first.focus();
              }
            }
          },
        },
      },
      [
        el('div', { className: 'secondary-header' }, [
          el('h2', { id: 'help-dialog-title' }, ['Help & limits']),
          closeBtn,
        ]),
        el('div', { className: 'help-dialog-body' }, [
          el('section', { className: 'help-section' }, [
            el('h3', {}, ['Service map (PS-04 dependency table)']),
            el('p', {}, [
              'Analyses proposed service changes against a supplied dependency table (60 services, 107 edges, 600 telemetry rows, 36 practice changes). Labels (High, Degraded, Uncertain) reflect simulated exposure under the active rule assumptions, never real outage predictions. "No consumers found under the current rules" is never a claim of safety.',
            ]),
          ]),
          el('section', { className: 'help-section' }, [
            el('h3', {}, ['Codebase map (static JS/TS import graph)']),
            el('p', {}, [
              `${CODE_DISCLAIMER_LINE} A code edge means file A imports file B as found by static AST parsing and TypeScript module resolution. Change reach walks those edges backwards (files that import the selected file directly or indirectly). Code edges have no strength, evidence, or service labels.`,
            ]),
          ]),
          el('section', { className: 'help-section' }, [
            el('h3', {}, ['What codebase scans cannot see']),
            el('p', {}, [CODE_NOT_FOLLOWED_LINE]),
          ]),
          el('section', { className: 'help-section' }, [
            el('h3', {}, ['Static vs served mode & privacy']),
            el('p', {}, [
              `Static mode (opening dist/web/index.html via file://) runs 100% offline in your browser: uploaded snapshots and codegraphs are never sent anywhere and nothing is persisted in browser storage. Local folder and GitHub URL scanning ${STATIC_SERVER_NEEDED_TEXT.replace('Needs', 'require').replace(' run npm run serve.', ' running npm run serve (bound strictly to 127.0.0.1).')}`,
            ]),
            el('p', {}, [
              'In served mode, local folders stay on your computer under explicit --allow-root directories, public GitHub repositories are downloaded by the local companion server into bounded memory only, and nothing from scanned repositories is ever installed or executed.',
            ]),
          ]),
          el('section', { className: 'help-section' }, [
            el('h3', {}, ['Keyboard shortcuts']),
            el('ul', { className: 'help-list' }, [
              el('li', {}, ['Tab between Service map and Codebase map, then use ArrowLeft / ArrowRight / Home / End to switch modes.']),
              el('li', {}, ['Press Escape to close dialogs or error alerts and return focus to the control that opened them.']),
            ]),
          ]),
        ]),
      ]
    );

    const backdrop = el(
      'div',
      {
        className: 'help-backdrop',
        on: {
          click: (ev) => {
            if (ev.target === backdrop) this.close();
          },
        },
      },
      [dialog]
    );

    clearAndAppend(this.hostSlot, [backdrop]);
    closeBtn.focus();
  }
}
