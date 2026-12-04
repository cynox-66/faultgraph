import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_TOOL_RESULT_BYTES = 1024 * 1024; // 1 MiB
export const MAX_VIEW_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB
export const VIEW_RESOURCE_URI = 'ui://faultgraph/panel.html';

export function resolveDefaultRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (here.includes(`${path.sep}dist${path.sep}`)) {
    return path.resolve(here, '../../..');
  }
  return path.resolve(here, '../..');
}

/** Format an error into a plain one-line message without stack traces or filesystem paths. */
export function formatSafeToolError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split(/[\r\n]+/, 1)[0]?.trim() || 'Unexpected tool error';
  return firstLine
    .replace(/(?:\/[^\s:,'")]+)+/g, '<path>')
    .replace(/[A-Za-z]:\\[^\s:,'")]+/g, '<path>');
}

export function assertWithinSizeLimit(
  payload: unknown,
  limitBytes = MAX_TOOL_RESULT_BYTES
): void {
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes > limitBytes) {
    throw new Error(
      `Tool result size (${bytes} bytes) exceeds 1 MiB limit (${limitBytes} bytes).`
    );
  }
}

export const FALLBACK_PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Faultgraph — Codebase Map Panel</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px; line-height: 1.45; }
    code { background: #f3f4f6; padding: 2px 5px; border-radius: 4px; }
  </style>
</head>
<body>
  <h2>Faultgraph</h2>
  <p>Read-only MCP App panel placeholder. Run <code>npm run build:web</code> to generate the bundled view.</p>
  <p>Text fallback brief is available in every tool response.</p>
</body>
</html>
`;

function readBoundedHtml(filePath: string): string {
  const html = fs.readFileSync(filePath, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > MAX_VIEW_HTML_BYTES) {
    throw new Error(`View HTML exceeds 10 MiB limit (${bytes} bytes).`);
  }
  return html;
}

/**
 * Resolve the single-file view HTML in order:
 * 1. `FAULTGRAPH_VIEW_HTML` env var (absolute path, optional)
 * 2. `<repoRoot>/dist/web/index.html`
 * Otherwise warns to stderr and returns the fallback shell.
 */
export function loadViewHtml(repoRoot: string): string {
  const envPath = process.env.FAULTGRAPH_VIEW_HTML?.trim();
  if (envPath) {
    if (path.isAbsolute(envPath) && fs.existsSync(envPath)) {
      return readBoundedHtml(envPath);
    }
    console.error(
      'Warning: FAULTGRAPH_VIEW_HTML is set but missing or not an absolute path; checking dist/web/index.html.'
    );
  }

  const bundlePath = path.join(repoRoot, 'dist', 'web', 'index.html');
  if (fs.existsSync(bundlePath)) {
    return readBoundedHtml(bundlePath);
  }

  console.error(
    'Warning: web bundle missing (expected dist/web/index.html). Run `npm run build:web`. Serving fallback panel.'
  );
  return FALLBACK_PANEL_HTML;
}
