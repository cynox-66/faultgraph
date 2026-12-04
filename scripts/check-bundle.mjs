#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 10 * 1024 * 1024;
const htmlPath = path.resolve('dist/web/index.html');

if (!fs.existsSync(htmlPath)) {
  console.error(`Bundle missing: ${htmlPath}. Run npm run build:web first.`);
  process.exit(1);
}

const html = fs.readFileSync(htmlPath, 'utf8');
const bytes = Buffer.byteLength(html, 'utf8');

if (bytes >= MAX_BYTES) {
  console.error(`FAIL: dist/web/index.html is ${bytes} bytes (>= 10 MiB limit).`);
  process.exit(1);
}

const urls = [...new Set(html.match(/https?:\/\/[^\s"'<>`\\)]+/g) ?? [])];
// Allowed: the SVG namespace constant and the project's own GitHub link (a clickable href, not a fetched resource).
const ALLOWED_URLS = new Set(['http://www.w3.org/2000/svg', 'https://github.com/cynox-66/faultgraph']);
const disallowedUrls = urls.filter((u) => !ALLOWED_URLS.has(u));
if (disallowedUrls.length > 0) {
  console.error(`FAIL: disallowed http(s) URL(s) in bundle: ${disallowedUrls.join(', ')}`);
  process.exit(1);
}

const forbiddenSubstrings = [
  'createSourceFile',
  'child_process',
  'codeload',
  'worker_threads',
  'node:crypto',
  'node:fs',
  'node:http',
  'node:https',
  'node:zlib',
  'externalized',
];

for (const token of forbiddenSubstrings) {
  if (html.includes(token)) {
    console.error(`FAIL: forbidden token "${token}" found in dist/web/index.html.`);
    process.exit(1);
  }
}

console.log(
  `check-bundle PASS: dist/web/index.html = ${bytes} bytes (${(bytes / 1024).toFixed(1)} KiB < 10 MiB), 0 forbidden tokens, 0 external URLs.`
);
