#!/usr/bin/env node
/**
 * A candidate answer for schema cases, produced by faultgraph's own Prisma scan
 * (`node dist/src/code/cli.js prisma <dir> --model M --field F`).
 *
 *   node eval/candidates/faultgraph-prisma.mjs --repo-root /tmp/inbox-zero \
 *     --case inbox-zero-schema-01 --model EmailAccount --field signature \
 *     --out /tmp/prisma-answers.json
 *
 * Every file the scan reports as a reader is answered will_break. A file that
 * reads the field through a Prisma argument without naming the model is answered
 * check_these, because the scan cannot attribute it.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const args = { cases: [], cli: path.resolve('dist/src/code/cli.js') };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  const v = argv[i + 1];
  if (a === '--repo-root') {
    args.repoRoot = v;
    i += 1;
  } else if (a === '--case') {
    args.cases.push({ id: v });
    i += 1;
  } else if (a === '--model') {
    args.cases[args.cases.length - 1].model = v;
    i += 1;
  } else if (a === '--field') {
    args.cases[args.cases.length - 1].field = v;
    i += 1;
  } else if (a === '--cli') {
    args.cli = v;
    i += 1;
  } else if (a === '--out') {
    args.out = v;
    i += 1;
  } else {
    throw new Error(`unknown argument ${a}`);
  }
}

const answers = { schema: 'candidate-answers/1', cases: [] };
for (const c of args.cases) {
  const res = spawnSync(process.execPath, [args.cli, 'prisma', args.repoRoot, '--model', c.model, '--field', c.field], {
    encoding: 'utf8',
  });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  if (res.status !== 0) throw new Error(`prisma scan failed:\n${out}`);
  const listed = [];
  let section = null;
  for (const line of out.split('\n')) {
    if (/^READERS OF /.test(line)) {
      section = 'readers';
      continue;
    }
    if (/^AMBIGUOUS /.test(line)) {
      section = 'ambiguous';
      continue;
    }
    const m = /^\s{2}(\S.*?)(?: \(\d+ read|:\d+ |$)/.exec(line);
    if (!m || !m[1]) continue;
    if (section === 'readers') {
      listed.push({ file: m[1], verdict: 'will_break', reason: `reads ${c.model}.${c.field} through the generated client` });
    } else if (section === 'ambiguous') {
      listed.push({ file: m[1], verdict: 'check_these', reason: `reads a field named ${c.field} without naming the model` });
    }
  }
  answers.cases.push({ id: c.id, answers: listed });
  console.log(
    `${c.id}: ${listed.filter((l) => l.verdict === 'will_break').length} will_break, ${listed.filter((l) => l.verdict === 'check_these').length} check_these`
  );
}
fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(path.resolve(args.out), `${JSON.stringify(answers, null, 2)}\n`, 'utf8');
console.log(`wrote ${args.out}`);
