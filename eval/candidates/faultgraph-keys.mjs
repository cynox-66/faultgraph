#!/usr/bin/env node
/**
 * A candidate answer for env and config cases, produced by faultgraph's own key
 * scan (`node dist/src/code/cli.js keys <dir> --out keys.json`).
 *
 *   node eval/candidates/faultgraph-keys.mjs --scan /tmp/formbricks-keys.json \
 *     --edge env --case formbricks-env-01 --key WEBAPP_URL --out /tmp/env-answers.json
 *
 * Every file the scan says reads the key is answered will_break, with the line
 * and the read form in the reason. Files that read it through a shape the scan
 * cannot follow are not guessed at; they are simply not answered, which the
 * scorer counts as unanswered rather than as not affected.
 */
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
      case '--scan':
        args.scan = take();
        break;
      case '--edge':
        args.edge = take();
        break;
      case '--case':
        args.cases.push({ id: take(), key: null, subpath: null });
        break;
      case '--key':
        if (args.cases.length === 0) throw new Error('--key must follow --case');
        args.cases[args.cases.length - 1].key = take();
        break;
      case '--subpath':
        if (args.cases.length === 0) throw new Error('--subpath must follow --case');
        args.cases[args.cases.length - 1].subpath = take();
        break;
      case '--out':
        args.out = take();
        break;
      default:
        throw new Error(`unknown argument ${a}`);
    }
  }
  if (!args.scan || !args.out || !args.edge) throw new Error('--scan, --edge and --out are required');
  if (args.edge !== 'env' && args.edge !== 'config') throw new Error('--edge must be env or config');
  return args;
}

const args = parseArgs(process.argv.slice(2));
const scan = JSON.parse(fs.readFileSync(args.scan, 'utf8'));
const answers = { schema: 'candidate-answers/1', cases: [] };

for (const c of args.cases) {
  let listed = [];
  if (args.edge === 'env') {
    if (!c.key) throw new Error(`case ${c.id} needs --key`);
    const reads = scan.reads.filter((r) => r.key === c.key);
    const byFile = new Map();
    for (const r of reads) {
      if (!byFile.has(r.file)) byFile.set(r.file, []);
      byFile.get(r.file).push(r);
    }
    // A typed env.KEY read stops compiling when the schema stops declaring the
    // key: that is a break. A raw process.env.KEY read is decided by the other
    // edge: if the variable is still set in a shipped .env the read survives,
    // and if nothing sets it the read loses its value. Only when the repository
    // carries no environment at all does the answer abstain.
    const judgement = scan.key_removal?.[c.key];
    listed = [...byFile.entries()].map(([file, rs]) => {
      // `const { KEY } = env` is a typed read through a destructuring pattern:
      // the binding carries the type the schema declares, so it breaks for the
      // same reason `env.KEY` does. Missing this once made the answer call a
      // breaking file safe, which is the one error this key refuses to make.
      const typed = rs.some((r) => r.form === 'typed-env' || r.form === 'typed-env.destructured');
      const forms = [...new Set(rs.map((r) => r.form))].join(', ');
      const lines = rs.map((r) => r.line).join(', ');
      if (typed) {
        return { file, verdict: 'will_break', reason: `reads env.${c.key} at line ${lines} (${forms}), which the schema would no longer declare` };
      }
      const verdict = judgement?.verdict === 'raw-reads-survive' ? 'not_affected' : judgement?.verdict === 'raw-reads-break' ? 'will_break' : 'check_these';
      return { file, verdict, reason: `reads the key raw at line ${lines} (${forms}); ${judgement?.reason ?? 'the environment is not in this repository'}` };
    });
  } else {
    if (!c.subpath) throw new Error(`case ${c.id} needs --subpath`);
    const wanted = c.subpath.startsWith('./') ? c.subpath : `./${c.subpath}`;
    listed = scan.config
      .filter((e) => e.subpath === wanted)
      .map((e) => ({
        file: e.file,
        verdict: 'will_break',
        reason: `imports ${e.specifier}, published by ${e.package_json} as ${e.subpath}`,
      }));
  }
  answers.cases.push({ id: c.id, answers: listed });
  console.log(`${c.id}: ${listed.length} file(s)`);
}

fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(args.out, `${JSON.stringify(answers, null, 2)}\n`, 'utf8');
console.log(`wrote ${args.out}`);
