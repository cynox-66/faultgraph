#!/usr/bin/env node
/**
 * npm `prepare` hook: builds dist/ so `npx github:cynox-66/faultgraph` works
 * straight from the repo. Skips the build when dist/ is already present
 * (e.g. local contributor install after `npm run build`).
 */
import fs from 'node:fs';
import { execSync } from 'node:child_process';

const built =
  fs.existsSync('dist/src/cli/standalone.js') && fs.existsSync('dist/web/index.html');
if (built) {
  console.log('prepare: dist/ already built, skipping');
} else {
  execSync('npm run build && npm run build:web', { stdio: 'inherit' });
}
