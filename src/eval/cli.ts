import fs from 'node:fs';
import path from 'node:path';
import { ANSWER_KEY_SCHEMA, CANDIDATE_ANSWERS_SCHEMA, loadAnswerKeyDirectory, loadCandidateAnswers, validateAnswerKey } from './key.js';
import type { AnswerKey } from './key.js';
import { scoreKey } from './score.js';
import { formatCaseLines, formatMarkdown, formatScoreTable } from './report.js';

function usage(): void {
  console.error(
    'Usage:\n' +
      '  npm run eval -- validate <key-dir>\n' +
      '  npm run eval -- cases <key-dir> [--repo <id>] [--edge <type>]\n' +
      '  npm run eval -- template <key-dir> <out.json>\n' +
      '  npm run eval -- score <key-dir> <answers.json> [--json] [--cases] [--markdown <out.md>]\n' +
      '\n' +
      'The key is a directory of answer-key/1 JSON files. A candidate answer is one\n' +
      'candidate-answers/1 JSON file covering any number of cases; a case with no\n' +
      'answer counts as unanswered, never as not_affected.'
  );
}

function parseFlags(argv: string[]): { rest: string[]; flags: Map<string, string | true> } {
  const rest: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg.startsWith('--')) {
      const name = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(name, next);
        i += 1;
      } else {
        flags.set(name, true);
      }
    } else {
      rest.push(arg);
    }
  }
  return { rest, flags };
}

function cmdValidate(keyDir: string): number {
  const { key, files } = loadAnswerKeyDirectory(keyDir);
  console.log(`key valid: ${files.length} file(s), ${key.repos.length} repo(s), ${key.cases.length} case(s)`);
  const verified = key.cases.filter((c) => c.oracle.kind === 'oracle').length;
  console.log(`  oracle-backed cases: ${verified}`);
  console.log(`  judgement cases:     ${key.cases.length - verified}`);
  const byType = new Map<string, number>();
  for (const c of key.cases) byType.set(c.edge_type, (byType.get(c.edge_type) ?? 0) + 1);
  for (const [type, count] of [...byType].sort()) console.log(`  ${type.padEnd(10)} ${count}`);
  return 0;
}

function cmdCases(keyDir: string, flags: Map<string, string | true>): number {
  const { key } = loadAnswerKeyDirectory(keyDir);
  const repo = flags.get('repo');
  const edge = flags.get('edge');
  for (const c of key.cases) {
    if (typeof repo === 'string' && c.repo !== repo) continue;
    if (typeof edge === 'string' && c.edge_type !== edge) continue;
    const flag = c.oracle.kind === 'oracle' ? 'oracle   ' : 'judgement';
    console.log(`${flag} ${c.id.padEnd(22)} ${c.repo.padEnd(12)} ${c.edge_type.padEnd(9)} ${c.change.summary}`);
    for (const e of c.expected) console.log(`    ${e.verdict.padEnd(13)} ${e.file}`);
  }
  return 0;
}

function cmdTemplate(keyDir: string, outPath: string): number {
  const { key } = loadAnswerKeyDirectory(keyDir);
  const doc = {
    schema: CANDIDATE_ANSWERS_SCHEMA,
    cases: key.cases.map((c) => ({ id: c.id, answers: [] })),
  };
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  console.log(`wrote ${outPath} with ${key.cases.length} empty case(s)`);
  return 0;
}

function cmdScore(keyDir: string, answersPath: string, flags: Map<string, string | true>): number {
  const { key } = loadAnswerKeyDirectory(keyDir);
  const answers = loadCandidateAnswers(answersPath);
  const report = scoreKey(key, answers);
  if (flags.has('json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatScoreTable(report));
    if (flags.has('cases')) {
      console.log('');
      console.log('PER CASE');
      console.log(formatCaseLines(report));
    }
  }
  const mdOut = flags.get('markdown');
  if (typeof mdOut === 'string') {
    fs.mkdirSync(path.dirname(path.resolve(mdOut)), { recursive: true });
    fs.writeFileSync(mdOut, `${formatMarkdown(report)}\n`, 'utf8');
    console.log(`\nmarkdown written to ${mdOut}`);
  }
  return 0;
}

/** Exported so tests can call the same entry point the CLI uses. */
export function runEvalCli(argv: string[]): number {
  const [command, ...tail] = argv;
  if (!command || command === '--help' || command === '-h') {
    usage();
    return command ? 0 : 2;
  }
  const { rest, flags } = parseFlags(tail);
  try {
    switch (command) {
      case 'validate': {
        const keyDir = rest[0];
        if (!keyDir) {
          usage();
          return 2;
        }
        return cmdValidate(keyDir);
      }
      case 'cases': {
        const keyDir = rest[0];
        if (!keyDir) {
          usage();
          return 2;
        }
        return cmdCases(keyDir, flags);
      }
      case 'template': {
        const [keyDir, out] = rest;
        if (!keyDir || !out) {
          usage();
          return 2;
        }
        return cmdTemplate(keyDir, out);
      }
      case 'score': {
        const [keyDir, answers] = rest;
        if (!keyDir || !answers) {
          usage();
          return 2;
        }
        return cmdScore(keyDir, answers, flags);
      }
      default:
        usage();
        return 2;
    }
  } catch (err) {
    console.error((err as Error).message);
    return 3;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).endsWith(path.join('eval', 'cli.js'));
if (invokedDirectly) {
  process.exit(runEvalCli(process.argv.slice(2)));
}

export type { AnswerKey };
export { ANSWER_KEY_SCHEMA, validateAnswerKey };
