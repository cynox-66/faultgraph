#!/usr/bin/env node
/**
 * A candidate answer produced by faultgraph itself, for scoring against the key.
 *
 * This is the baseline the answer key exists to measure: what the tool answers
 * today, with no stage-2 code. It reads the tool's own CLI output rather than
 * re-implementing anything, so the number belongs to the tool and not to this
 * script.
 *
 *   node eval/candidates/faultgraph-reach.mjs \
 *     --codegraph /tmp/immich-cg.json \
 *     --case immich-import-01 --file src/utils/misc.ts --out /tmp/answers.json
 *
 * `--file` is the file as the codegraph names it (relative to the scanned root).
 * Every file the tool lists as a direct importer is answered will_break, which is
 * what the tool means by BREAKS. Nothing else is answered, so a case the tool
 * cannot answer stays unanswered instead of being guessed.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = { cases: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} needs a value`);
      i += 1;
      return v;
    };
    switch (a) {
      case '--codegraph':
        args.codegraph = take();
        break;
      case '--case':
        args.cases.push({ id: take(), file: null });
        break;
      case '--file':
        if (args.cases.length === 0) throw new Error('--file must follow --case');
        args.cases[args.cases.length - 1].file = take();
        break;
      case '--prefix':
        args.prefix = take();
        break;
      case '--out':
        args.out = take();
        break;
      case '--cli':
        args.cli = take();
        break;
      default:
        throw new Error(`unknown argument ${a}`);
    }
  }
  for (const required of ['codegraph', 'out']) {
    if (!args[required]) throw new Error(`--${required.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} is required`);
  }
  if (args.cases.length === 0) throw new Error('at least one --case is required');
  for (const c of args.cases) if (!c.file) throw new Error(`case ${c.id} has no --file`);
  args.cli = args.cli ?? path.resolve('dist/src/code/cli.js');
  return args;
}

const args = parseArgs(process.argv.slice(2));
const answers = { schema: 'candidate-answers/1', cases: [] };

for (const c of args.cases) {
  const res = spawnSync(process.execPath, [args.cli, 'reach', args.codegraph, c.file, '--direction', 'imported_by'], {
    encoding: 'utf8',
  });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  if (res.status !== 0) throw new Error(`reach failed for ${c.file}:\n${out}`);
  const listed = [];
  let inBreaks = false;
  for (const line of out.split('\n')) {
    if (/^BREAKS\b/.test(line)) {
      inBreaks = true;
      continue;
    }
    if (/^(DOWNSTREAM|NO PATH|IMPORTS|CYCLES|BOUNDARY)\b/.test(line)) inBreaks = false;
    if (inBreaks) {
      const m = /^- (.+?)(?: \((?:runtime|type-only|dynamic)[^)]*\))?(?: \[[^\]]*\])?$/.exec(line.trim());
      if (m) listed.push(m[1]);
    }
  }
  const prefix = args.prefix ?? '';
  answers.cases.push({
    id: c.id,
    answers: listed.map((file) => ({
      file: prefix ? `${prefix}${file}` : file,
      verdict: 'will_break',
      reason: 'listed by faultgraph as a direct importer (depth 1, imported_by)',
    })),
  });
  console.log(`${c.id}: ${listed.length} file(s) from ${c.file}`);
}

fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(args.out, `${JSON.stringify(answers, null, 2)}\n`, 'utf8');
console.log(`wrote ${args.out}`);
