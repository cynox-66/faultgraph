#!/usr/bin/env node
/**
 * Turn `faultgraph check --json` into the one comment a reviewer reads.
 *
 * Three states, and they are not the same tick:
 *   exit 1  a break is proven          -> red, the job fails
 *   exit 6  could not prove it safe    -> amber, the job passes but the comment
 *                                          never says the change is safe
 *   exit 0  nothing proven to break    -> green
 *
 * Usage: node scripts/check-comment.mjs <report.json>
 */
import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: check-comment.mjs <report.json>');
  process.exit(2);
}

const report = JSON.parse(fs.readFileSync(file, 'utf8'));
const findings = Array.isArray(report.findings) ? report.findings : [];
const abstentions = Array.isArray(report.abstentions) ? report.abstentions : [];
const willBreak = findings.filter((f) => f.verdict === 'will_break');
const check = findings.filter((f) => f.verdict === 'check');
const exitCode = typeof report.exit_code === 'number' ? report.exit_code : willBreak.length > 0 ? 1 : abstentions.length > 0 ? 6 : 0;

const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 12) : '?');
const heading =
  exitCode === 1
    ? `faultgraph check: ${willBreak.length} proven break${willBreak.length === 1 ? '' : 's'}`
    : exitCode === 6
      ? 'faultgraph check: could not prove this change safe'
      : 'faultgraph check: nothing in the changed surface breaks a consumer';

const lines = [];
lines.push(`### ${heading}`);
lines.push('');
lines.push(
  `Base \`${short(report.base)}\` to head \`${short(report.head)}\`${report.dirty ? ' (the scanned tree had uncommitted changes)' : ''}. ` +
    `Coverage: ${report.stats?.head_files ?? '?'} file(s), ${report.stats?.head_edges ?? '?'} edge(s) at head.`
);
lines.push('');

if (willBreak.length > 0) {
  lines.push(`**Will break (${willBreak.length})**`);
  lines.push('');
  for (const f of willBreak) {
    lines.push(`- \`${f.file}:${f.line}\` _${f.family}_ - ${f.reason}`);
  }
  lines.push('');
}

if (check.length > 0) {
  lines.push(`**Check these (${check.length})**`);
  lines.push('');
  const shown = check.slice(0, 20);
  for (const f of shown) {
    lines.push(`- \`${f.file}:${f.line}\` _${f.family}_ - ${f.reason}`);
  }
  if (check.length > shown.length) {
    lines.push(`- ... and ${check.length - shown.length} more; run \`faultgraph check --base ${short(report.base)}\` locally for the full list.`);
  }
  lines.push('');
}

if (abstentions.length > 0) {
  lines.push(`**Cannot prove either way (${abstentions.length})**`);
  lines.push('');
  for (const a of abstentions) lines.push(`- ${a}`);
  lines.push('');
}

if (exitCode === 0) {
  lines.push('Nothing in the changed surface breaks a consumer this scan can see.');
} else if (exitCode === 6) {
  lines.push(
    'No break is proven, and this check **cannot** call the change safe. Read the list above before merging.'
  );
} else {
  lines.push('At least one consumer provably breaks. This job fails until it is fixed or the change is abandoned.');
}

lines.push('');
lines.push('<sub>faultgraph - static import and export analysis. No code was executed.</sub>');

process.stdout.write(`${lines.join('\n')}\n`);
