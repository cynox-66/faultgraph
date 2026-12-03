/**
 * Corner fullscreen toggle for graph windows.
 *
 * The button lives in the bottom-right corner of the graph stage and takes the
 * whole pane (header, toolbar, canvas, legend) fullscreen, so every control
 * stays available in the enlarged view. The canvases' own ResizeObservers
 * resize Cytoscape across the transition; selection, dimming and layout are
 * untouched because the same DOM subtree and cy instance are reused.
 * Exit paths: the toggle flips to an "exit" icon, and the browser's native
 * Escape handling also leaves fullscreen.
 */

import { el } from './dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const EXPAND_D = 'M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4';
const SHRINK_D = 'M6 2v4H2M10 6h4V2M14 10h-4v4M6 14v-4H2';

function cornerIcon(d: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.7');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

export interface FullscreenToggleOptions {
  /** The .graph-stage element; hosts the button and is already positioned. */
  stage: HTMLElement;
  /** The pane taken fullscreen (keeps toolbar and legend with the canvas). */
  target: HTMLElement;
  /** Accessible name of the graph window, used in the button label. */
  label: string;
}

export function attachFullscreenToggle({ stage, target, label }: FullscreenToggleOptions): void {
  if (typeof target.requestFullscreen !== 'function') return;

  const syncIcon = (): void => {
    const active = document.fullscreenElement === target;
    btn.replaceChildren(cornerIcon(active ? SHRINK_D : EXPAND_D));
    btn.setAttribute('aria-label', active ? `Exit ${label} fullscreen` : `View ${label} fullscreen`);
    btn.setAttribute('title', active ? 'Exit fullscreen' : 'Fullscreen');
    btn.classList.toggle('is-active', active);
    target.classList.toggle('graph-pane-fullscreen', active);
  };

  const toggle = (): void => {
    const request =
      document.fullscreenElement === target
        ? document.exitFullscreen()
        : target.requestFullscreen();
    // Fullscreen can be rejected (permissions policy, transient state); the
    // fullscreenchange listener is the only state sync, so a rejection is
    // safely a no-op.
    Promise.resolve(request).catch(() => undefined);
  };

  const btn = el('button', {
    className: 'btn btn-sm graph-fullscreen-btn',
    attrs: { type: 'button', 'aria-label': `View ${label} fullscreen`, title: 'Fullscreen' },
    on: { click: toggle },
  });

  document.addEventListener('fullscreenchange', syncIcon);
  syncIcon();
  stage.appendChild(btn);
}
