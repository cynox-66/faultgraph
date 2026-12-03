/**
 * Safe plain-text-only DOM helpers.
 * Every string child is inserted via `document.createTextNode`, never `innerHTML`,
 * guaranteeing untrusted workbook/evidence strings render strictly as plain text (T11).
 */

export type ChildNode = Node | string | number | null | undefined | false;

export interface ElementOptions {
  className?: string;
  id?: string;
  attrs?: Record<string, string>;
  dataset?: Record<string, string>;
  on?: Partial<Record<keyof HTMLElementEventMap, (ev: Event) => void>>;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElementOptions = {},
  children: ChildNode[] = []
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.id) node.id = options.id;
  if (options.attrs) {
    for (const [k, v] of Object.entries(options.attrs)) {
      node.setAttribute(k, v);
    }
  }
  if (options.dataset) {
    for (const [k, v] of Object.entries(options.dataset)) {
      node.dataset[k] = v;
    }
  }
  if (options.on) {
    for (const [event, handler] of Object.entries(options.on)) {
      if (handler) node.addEventListener(event, handler);
    }
  }
  appendChildren(node, children);
  return node;
}

export function appendChildren(parent: HTMLElement, children: ChildNode[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      parent.appendChild(document.createTextNode(String(child)));
    } else {
      parent.appendChild(child);
    }
  }
}

export function clearAndAppend(parent: HTMLElement, children: ChildNode[]): void {
  parent.replaceChildren();
  appendChildren(parent, children);
}
