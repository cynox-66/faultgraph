#!/usr/bin/env node
// Builds the static output for the hosted site into public/:
//   /            dist/landing/index.html (React landing, scripts/build-landing.mjs via vite)
//   /setup       site/setup.html
//   /pricing     site/pricing.html   /docs   site/docs.html
//   /assets/*    site/assets/*       /app/   dist/web/index.html (the workbench, unchanged)
// Run after `npm run build:web`. Fails loudly if an input is missing.
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const out = path.join(root, 'public');
const inputs = [
  ['dist/landing/index.html', 'index.html'],
  ['site/setup.html', 'setup.html'],
  ['site/pricing.html', 'pricing.html'],
  ['site/docs.html', 'docs.html'],
  ['site/maps.html', 'maps.html'],
  ['site/how-it-works.html', 'how-it-works.html'],
  ['site/why-faultgraph.html', 'why-faultgraph.html'],
  ['site/use-cases.html', 'use-cases.html'],
  ['site/compare.html', 'compare.html'],
  ['site/faq.html', 'faq.html'],
  ['site/site.css', 'site.css'],
  ['site/site.js', 'site.js'],
  ['site/robots.txt', 'robots.txt'],
  ['site/sitemap.xml', 'sitemap.xml'],
  ['dist/web/index.html', 'app/index.html'],
];

// Copy every asset under site/assets/ recursively (screenshots, fonts, ...).
function walk(dir) {
  const out = [];
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}
for (const p of walk(path.join(root, 'site/assets'))) {
  inputs.push([path.relative(root, p), path.join('assets', path.relative(path.join(root, 'site/assets'), p))]);
}

// Landing build is code-split: copy its hashed chunks, fonts and css under /l/.
for (const p of walk(path.join(root, 'dist/landing/l'))) {
  inputs.push([path.relative(root, p), path.join('l', path.relative(path.join(root, 'dist/landing/l'), p))]);
}

for (const [src] of inputs) {
  if (!fs.existsSync(path.join(root, src))) {
    console.error(`compose-site: missing input ${src}`);
    process.exit(1);
  }
}
fs.rmSync(out, { recursive: true, force: true });
for (const [src, dest] of inputs) {
  const to = path.join(out, dest);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(root, src), to);
}
console.log(`compose-site: wrote ${inputs.length} files to public/`);
