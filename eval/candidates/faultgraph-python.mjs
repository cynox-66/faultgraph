#!/usr/bin/env node
/**
 * A candidate answer for Python import cases, produced by faultgraph's own
 * Python import scan (`node dist/src/code/cli.js python <dir> --move old:new`).
 *
 *   node eval/candidates/faultgraph-python.mjs --key eval/answer-key/python.json \
 *     --repo flask=/tmp/pyrepos/flask --out /tmp/python-answers.json
 *
 * Every file the scan reports as an importer of the moved module is answered
 * will_break. A file that never names the module is not answered at all: silence
 * is unanswered, never not_affected.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const args = { repos: new Map(), cli: path.resolve('dist/src/code/cli.js') };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  const v = argv[i + 1];
  if (a === '--key') {
    args.key = v;
    i += 1;
  } else if (a === '--repo') {
    const [id, dir] = (v ?? '').split('=');
    args.repos.set(id, dir);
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
if (!args.key) throw new Error('--key is required');

const key = JSON.parse(fs.readFileSync(args.key, 'utf8'));
const answers = { schema: 'candidate-answers/1', cases: [] };
for (const c of key.cases) {
  const dir = args.repos.get(c.repo);
  if (dir === undefined) throw new Error(`no checkout given for repo ${c.repo}`);
  const detail = c.change?.detail ?? '';
  const m = /move\s+(\S+)\s+to\s+(\S+)/.exec(detail);
  if (!m) throw new Error(`case ${c.id}: cannot read a move from detail "${detail}"`);
  const res = spawnSync(process.execPath, [args.cli, 'python', dir, '--move', `${m[1]}:${m[2]}`], { encoding: 'utf8' });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  if (res.status !== 0) throw new Error(`python scan failed for ${c.id}:\n${out}`);
  const listed = [];
  let inImporters = false;
  for (const line of out.split('\n')) {
    if (/^IMPORTERS:/.test(line)) {
      inImporters = true;
      continue;
    }
    if (!inImporters) continue;
    const hit = /^ {2}(\S+) \((.*)\)$/.exec(line);
    if (!hit) continue;
    listed.push({ file: hit[1], verdict: 'will_break', reason: `imports ${m[1]}'s module: ${hit[2]}` });
  }
  answers.cases.push({ id: c.id, answers: listed });
  console.log(`${c.id}: ${listed.length} will_break`);
}

fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(args.out, `${JSON.stringify(answers, null, 2)}\n`, 'utf8');
console.log(`wrote ${args.out}`);
