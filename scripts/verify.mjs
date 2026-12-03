#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function runStep(name, cmd, args) {
  console.log(`\n==> [verify] ${name}`);
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    console.error(`\nverify FAILED at step "${name}" (exit ${res.status ?? 1}).`);
    process.exit(res.status ?? 1);
  }
  return res.stdout ?? '';
}

runStep('typecheck', 'npm', ['run', 'typecheck']);
runStep('build', 'npm', ['run', 'build']);
runStep('build:web', 'npm', ['run', 'build:web']);

const testFiles = fs
  .readdirSync(path.resolve('dist/tests'))
  .filter((f) => f.endsWith('.test.js'))
  .sort()
  .map((f) => path.join('dist/tests', f));
const testOut = runStep('tests', process.execPath, ['--test', ...testFiles]);
const bundleOut = runStep('check-bundle', process.execPath, ['scripts/check-bundle.mjs']);
const licenseOut = runStep('licenses', process.execPath, ['scripts/licenses.mjs', '--check']);

const countMatch = (label) => {
  const re = new RegExp(`[#ℹ]\\s+${label}\\s+(\\d+)`);
  const m = re.exec(testOut);
  return m ? m[1] : '?';
};

const bundleLine = bundleOut.trim().split('\n').pop() ?? '';
const licenseLine = licenseOut.trim().split('\n').pop() ?? '';

console.log('\n==================== VERIFY SUMMARY ====================');
console.log(`Node: ${process.version}`);
console.log(
  `Tests: ${countMatch('tests')} total (${countMatch('suites')} suites) | pass=${countMatch('pass')} | fail=${countMatch('fail')} | skipped=${countMatch('skipped')}`
);
console.log(`Bundle: ${bundleLine}`);
console.log(`Licenses: ${licenseLine}`);
console.log('verify PASS: all 6 checks completed without failure.');
console.log('========================================================');
