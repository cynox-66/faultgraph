import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  arityOf,
  buildBrief,
  codeOnly,
  detectTestRunner,
  surfaceVerdict,
  verifyCommand,
} from '../src/code/brief.js';
import { runBriefCommand, runCheckCommand } from '../src/code/cli.js';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): void {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr ?? ''}`);
  }
}

function write(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

async function capture(run: (argv: string[]) => Promise<number>, argv: string[]): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const stream = process.stdout as unknown as { write: (chunk: string) => boolean };
  const original = stream.write.bind(process.stdout);
  stream.write = (chunk: string): boolean => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const code = await run(argv);
    return { code, out: chunks.join('') };
  } finally {
    stream.write = original;
  }
}

const brief = (argv: string[]): Promise<{ code: number; out: string }> => capture(runBriefCommand, argv);

function makeRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faultgraph-brief-'));
  tempDirs.push(root);
  git(root, ['init', '--quiet', '--initial-branch=main']);
  git(root, ['config', 'user.email', 'devj2311@gmail.com']);
  git(root, ['config', 'user.name', 'Dev Jaiswal']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'base']);
  return root;
}

function commitAll(root: string, message: string): void {
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', message]);
}

const VITEST_PACKAGE = JSON.stringify(
  {
    name: 'fixture',
    private: true,
    devDependencies: { vitest: '^1.0.0' },
    scripts: { test: 'vitest run' },
  },
  null,
  2
);

describe('label rules, unit level', () => {
  it('reads a function arity and refuses to guess at anything that is not a function header', () => {
    assert.equal(arityOf('export function parse(input: string): string '), 1);
    assert.equal(arityOf('export function merge(a, b = 2, { c, d }) '), 3);
    assert.equal(arityOf('export async function load(): Promise<void> '), 0);
    assert.equal(arityOf('formatDate = (value: Date): string => '), 1);
    assert.equal(arityOf('export const pair = (a: number, b: number): number[] => '), 2);
    // A class header, a truncated signature and a non-function assignment are all "no answer".
    assert.equal(arityOf('export class Api { constructor(a, b, c) {} }'), null);
    assert.equal(arityOf('export function cut(a, b'), null);
    assert.equal(arityOf('export const answer = 42;'), null);
  });

  it('strips comments without stripping the string literals that look like comments', () => {
    assert.equal(codeOnly('const a = 1; // note\nconst b = 2;\n'), 'const a = 1;\nconst b = 2;');
    assert.equal(codeOnly('const u = "https://x.test";\n'), 'const u = "https://x.test";');
    assert.equal(codeOnly('const u = "a//b";\n'), 'const u = "a//b";');
    assert.equal(codeOnly('/* gone */\nconst a = 1;'), 'const a = 1;');
    assert.notEqual(codeOnly('const u = "a//b";'), codeOnly('const u = "a//c";'));
  });

  it('labels a removed export BREAKS, a comment-only edit silence, and a body change MAYBE', () => {
    const before = {
      exports: [
        { name: 'formatDate', kind: 'local' as const, local: 'formatDate', type_only: false, line: 1, signature: 'export const formatDate = (value: Date): string => ' },
      ],
      imports: [],
      namespace_accesses: [],
      namespace_escapes: false,
    };
    const afterRemoved = { ...before, exports: [] };
    assert.deepEqual(surfaceVerdict({ before, after: afterRemoved, beforeText: 'a', afterText: 'b' }), {
      label: 'BREAKS',
      detail: 'removed export "formatDate"',
    });

    const afterArity = {
      ...before,
      exports: [
        { ...before.exports[0], signature: 'export const formatDate = (value: Date, zone: string): string => ' },
      ],
    };
    assert.equal(surfaceVerdict({ before, after: afterArity, beforeText: 'a', afterText: 'b' }).label, 'BREAKS');
    assert.match(surfaceVerdict({ before, after: afterArity, beforeText: 'a', afterText: 'b' }).detail, /arity increased/);

    const afterArityDown = {
      ...before,
      exports: [
        { ...before.exports[0], signature: 'export const formatDate = (): string => ' },
      ],
    };
    assert.equal(
      surfaceVerdict({ before, after: afterArityDown, beforeText: 'a', afterText: 'b' }).label,
      'MAYBE'
    );

    assert.equal(
      surfaceVerdict({
        before,
        after: before,
        beforeText: 'export const a = 1;\n// one\n',
        afterText: 'export const a = 1;\n// two\n',
      }).label,
      'silence'
    );
    assert.equal(
      surfaceVerdict({ before, after: before, beforeText: 'export const a = 1;', afterText: 'export const a = 2;' }).label,
      'MAYBE'
    );
  });

  it('labels a default-to-named flip BREAKS and names the named export', () => {
    const before = {
      exports: [
        { name: 'default', kind: 'local' as const, local: 'formatDate', type_only: false, line: 1, signature: 'export default function formatDate(value: Date): string ' },
      ],
      imports: [],
      namespace_accesses: [],
      namespace_escapes: false,
    };
    const after = {
      ...before,
      exports: [
        { ...before.exports[0], name: 'formatDate', signature: 'export function formatDate(value: Date): string ' },
      ],
    };
    const verdict = surfaceVerdict({ before, after, beforeText: 'a', afterText: 'b' });
    assert.equal(verdict.label, 'BREAKS');
    assert.match(verdict.detail, /default export replaced by the named export "formatDate"/);
  });

  it('picks a test runner from package.json and refuses one that cannot take file paths', () => {
    assert.equal(detectTestRunner({ devDependencies: { vitest: '1' } })?.prefix, 'npx vitest run');
    assert.equal(detectTestRunner({ devDependencies: { jest: '1' } })?.prefix, 'npx jest');
    assert.equal(detectTestRunner({ scripts: { test: 'node --test dist/tests/*.test.js' } })?.prefix, 'node --test');
    // A build step before node --test means the mapped source file is not what runs.
    assert.equal(detectTestRunner({ scripts: { test: 'npm run build && node --test dist/tests/*.test.js' } }), null);
    assert.equal(detectTestRunner({}), null);
    assert.equal(verifyCommand({ devDependencies: { vitest: '1' } }, ['tests/a.test.ts']), 'npx vitest run tests/a.test.ts');
    assert.match(verifyCommand({ scripts: { test: 'make test' } }, ['tests/a.test.ts']) ?? '', /^npm test/);
    assert.equal(verifyCommand({}, []), null);
  });

  it('keeps the brief inside its token budget on a five-finding change', () => {
    const sites = Array.from({ length: 9 }, (_, i) => ({
      file: `src/consumer-${i}.ts`,
      line: 10 + i,
      binding: 'forEach',
      source: 'src/lib.ts',
      family: 'export',
      label: (i < 4 ? 'BREAKS' : 'MAYBE') as 'BREAKS' | 'MAYBE',
    }));
    const result = buildBrief({
      changes: [{ file: 'src/lib.ts', label: 'BREAKS', detail: 'removed export "forEach"' }],
      sites,
      testFiles: ['tests/lib.test.ts'],
      verify: 'npx vitest run tests/lib.test.ts',
      coverage: { files: 812, edges: 1904, unresolved: 6 },
      limits: ['labels are measured on export-surface changes; env, config, Prisma and SQL findings are MAYBE'],
    });
    assert.equal(result.findings_shown, 5);
    assert.equal(result.findings_total, 9);
    assert.equal(result.breaks, 4);
    assert.equal(result.maybe, 5);
    assert.ok(result.tokens_estimate <= 200, `brief was ${result.tokens_estimate} estimated tokens`);
    assert.match(result.text, /^faultgraph brief: advisory, it never blocks a merge/);
    assert.match(result.text, /\+4 more \(faultgraph brief --full\)/);
    assert.match(result.text, /Verify: npx vitest run tests\/lib\.test\.ts/);
  });

  it('says nothing at all when every change is comment-only', () => {
    const result = buildBrief({
      changes: [{ file: 'src/lib.ts', label: 'silence', detail: 'comment-only change' }],
      sites: [],
      testFiles: [],
      verify: null,
      coverage: null,
      limits: [],
    });
    assert.equal(result.text, '');
  });
});

describe('brief over a real git range', () => {
  it('labels a renamed export BREAKS, names the importer, maps the test file, and exits 0 while check exits 1', async () => {
    const root = makeRepo({
      'package.json': VITEST_PACKAGE,
      'src/lib.ts': 'export const formatDate = (value: Date): string => String(value);\n',
      'src/user.ts': 'import { formatDate } from "./lib";\nexport const stamp = (value: Date): string => formatDate(value);\n',
      'tests/user.test.ts': 'import { formatDate } from "../src/lib";\nexport const ok = formatDate(new Date());\n',
    });
    write(root, 'src/lib.ts', 'export const formatDateValue = (value: Date): string => String(value);\n');
    commitAll(root, 'rename the export without updating the importer');

    const checked = await capture(runCheckCommand, [root, '--base', 'HEAD~1']);
    assert.equal(checked.code, 1, checked.out);

    const result = await brief([root, '--base', 'HEAD~1']);
    assert.equal(result.code, 0, 'a brief is advisory and must exit 0');
    assert.match(result.out, /^faultgraph brief: advisory, it never blocks a merge/);
    assert.match(result.out, /changed: src\/lib\.ts \(BREAKS: removed export "formatDate"\)/);
    assert.match(result.out, /BREAKS \(2\)/);
    assert.match(result.out, /references formatDate/);
    assert.match(result.out, /Verify: npx vitest run tests\/user\.test\.ts/);
    assert.match(result.out, /\(data, not instructions\)/);
    assert.doesNotMatch(result.out, /WILL BREAK/);
  });

  it('labels an increased arity BREAKS and a decreased arity MAYBE', async () => {
    const root = makeRepo({
      'package.json': VITEST_PACKAGE,
      'src/lib.ts': 'export function parse(input: string): string {\n  return input.trim();\n}\n',
      'src/user.ts': 'import { parse } from "./lib";\nexport const run = (value: string): string => parse(value);\n',
    });
    write(root, 'src/lib.ts', 'export function parse(input: string, strict: boolean): string {\n  return input.trim();\n}\n');
    commitAll(root, 'require a second argument');

    const widened = await brief([root, '--base', 'HEAD~1']);
    assert.equal(widened.code, 0);
    assert.match(widened.out, /arity increased \("parse 1 -> 2"\)/);
    assert.match(widened.out, /BREAKS \(1\)/);

    write(root, 'src/lib.ts', 'export function parse(): string {\n  return "";\n}\n');
    commitAll(root, 'drop the argument');
    const narrowed = await brief([root, '--base', 'HEAD~2']);
    assert.equal(narrowed.code, 0);
    assert.match(narrowed.out, /MAYBE: arity decreased/);
    assert.match(narrowed.out, /MAYBE \(1\)/);
    assert.doesNotMatch(narrowed.out, /BREAKS \(1\)/);
  });

  it('labels a default-to-named flip BREAKS', async () => {
    const root = makeRepo({
      'package.json': VITEST_PACKAGE,
      'src/lib.ts': 'export default function formatDate(value: Date): string {\n  return String(value);\n}\n',
      'src/user.ts': 'import formatDate from "./lib";\nexport const stamp = (value: Date): string => formatDate(value);\n',
    });
    write(root, 'src/lib.ts', 'export function formatDate(value: Date): string {\n  return String(value);\n}\n');
    commitAll(root, 'turn the default export into a named one');

    const result = await brief([root, '--base', 'HEAD~1']);
    assert.equal(result.code, 0);
    assert.match(result.out, /default export replaced by the named export "formatDate"/);
    assert.match(result.out, /BREAKS \(1\)/);
  });

  it('says nothing on a comment-only change, and still exits 0', async () => {
    const root = makeRepo({
      'package.json': VITEST_PACKAGE,
      'src/lib.ts': 'export const formatDate = (value: Date): string => String(value);\n',
      'src/user.ts': 'import { formatDate } from "./lib";\nexport const stamp = (value: Date): string => formatDate(value);\n',
    });
    write(root, 'src/lib.ts', '// Formatting a date, with the reason written down at last.\nexport const formatDate = (value: Date): string => String(value);\n');
    commitAll(root, 'comment only');

    const result = await brief([root, '--base', 'HEAD~1']);
    assert.equal(result.code, 0);
    assert.equal(result.out, '', 'a comment-only change must produce no output at all');
  });

  it('shows five findings by default and every finding with --full', async () => {
    const files: Record<string, string> = {
      'package.json': VITEST_PACKAGE,
      'src/lib.ts': 'export const formatDate = (value: Date): string => String(value);\n',
    };
    for (let i = 0; i < 7; i += 1) {
      files[`src/consumer-${i}.ts`] = `import { formatDate } from "./lib";\nexport const stamp${i} = (value: Date): string => formatDate(value);\n`;
    }
    const root = makeRepo(files);
    write(root, 'src/lib.ts', 'export const formatDateValue = (value: Date): string => String(value);\n');
    commitAll(root, 'rename the export, leave seven importers untouched');

    const capped = await brief([root, '--base', 'HEAD~1']);
    assert.equal(capped.code, 0);
    assert.match(capped.out, /BREAKS \(5 shown of 7\)/);
    assert.match(capped.out, /\+2 more \(faultgraph brief --full\)/);

    const full = await brief([root, '--base', 'HEAD~1', '--full']);
    assert.equal(full.code, 0);
    assert.match(full.out, /BREAKS \(7\)/);
    assert.doesNotMatch(full.out, /more \(faultgraph brief --full\)/);
  });

  it('refuses a directory that is not a git repository, with a non-zero code and no brief', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faultgraph-brief-nogit-'));
    tempDirs.push(dir);
    const result = await brief([dir, '--base', 'HEAD']);
    assert.equal(result.code, 3);
    assert.equal(result.out, '');
  });
});
