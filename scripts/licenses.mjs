#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_LICENSES = new Set([
  'MIT',
  'Apache-2.0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
]);

const SPECIAL_ALLOW_NOTES = new Map([
  [
    'jszip',
    {
      acceptedLicense: '(MIT OR GPL-3.0-or-later)',
      note: 'Used under MIT (reading .xlsx zip archives in M1 & building zips in tests)',
    },
  ],
]);

const NOTES_BY_PKG = new Map([
  ['@modelcontextprotocol/sdk', 'MCP server and stdio/in-memory transports'],
  ['cytoscape', 'Interactive dependency and focus import graph rendering'],
  ['typescript', 'TypeScript compiler (`tsc`) and static JS/TS AST extractor (exact pin)'],
  ['zod', 'MCP tool input schema definitions'],
  ['@types/cytoscape', 'TypeScript declarations for Cytoscape'],
  ['@types/node', 'TypeScript declarations for Node.js built-ins'],
  ['exceljs', 'Test fixture workbook generation in M1 tests'],
  ['tsx', 'TypeScript execution helper (dev)'],
  ['vite', 'Browser bundler (`engines.node: ^20.19.0 || >=22.12.0`)'],
  ['vite-plugin-singlefile', 'Inlines JS/CSS into single `dist/web/index.html`'],
]);

const checkMode = process.argv.includes('--check');
const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.resolve('package-lock.json'), 'utf8'));

const rows = [];
for (const [kind, mapObj] of [
  ['runtime', pkg.dependencies ?? {}],
  ['dev', pkg.devDependencies ?? {}],
]) {
  for (const name of Object.keys(mapObj)) {
    const lockEntry = lock.packages?.[`node_modules/${name}`];
    const pkgMetaPath = path.resolve('node_modules', name, 'package.json');
    const installedMeta = fs.existsSync(pkgMetaPath)
      ? JSON.parse(fs.readFileSync(pkgMetaPath, 'utf8'))
      : null;

    const version = lockEntry?.version ?? installedMeta?.version ?? 'MISSING';
    const rawLicense = installedMeta?.license ?? lockEntry?.license ?? 'MISSING';
    const license =
      typeof rawLicense === 'string' ? rawLicense : JSON.stringify(rawLicense);

    const special = SPECIAL_ALLOW_NOTES.get(name);
    const allowed =
      ALLOWED_LICENSES.has(license) || (special && special.acceptedLicense === license);

    if (checkMode && !allowed) {
      console.error(
        `FAIL: Disallowed or missing licence for ${name}@${version}: "${license}".`
      );
      process.exit(1);
    }

    rows.push({
      name,
      kind,
      version,
      license,
      note:
        special?.note ??
        NOTES_BY_PKG.get(name) ??
        `${kind} dependency`,
    });
  }
}

console.log('| Package | Kind | Locked version | Licence (`package.json`) | Notes |');
console.log('| --- | --- | --- | --- | --- |');
for (const r of rows) {
  console.log(
    `| \`${r.name}\` | ${r.kind} | \`${r.version}\` | \`${r.license}\` | ${r.note} |`
  );
}
if (checkMode) {
  console.log(`\nlicenses PASS: ${rows.length} direct packages verified against allow-list.`);
}
