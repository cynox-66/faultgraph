import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCheckCommand } from '../src/code/cli.js';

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

/** Run the command with stdout captured, so the test reads what a user reads. */
async function capture(argv: string[]): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const stream = process.stdout as unknown as { write: (chunk: string) => boolean };
  const original = stream.write.bind(process.stdout);
  stream.write = (chunk: string): boolean => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const code = await runCheckCommand(argv);
    return { code, out: chunks.join('') };
  } finally {
    stream.write = original;
  }
}

function makeRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faultgraph-check-cli-'));
  tempDirs.push(root);
  git(root, ['init', '--quiet', '--initial-branch=main']);
  git(root, ['config', 'user.email', 'devj2311@gmail.com']);
  git(root, ['config', 'user.name', 'Dev Jaiswal']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  write(root, 'src/lib.ts', 'export const formatDate = (value: Date): string => String(value);\n');
  write(
    root,
    'src/user.ts',
    'import { formatDate } from "./lib";\nexport const stamp = (value: Date): string => formatDate(value);\n'
  );
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'base: formatDate exists']);
  return root;
}

describe('check --base over a real git range', () => {
  it('exits 1 with the finding when a renamed export leaves its importer untouched, then exits 0 once the importer is updated', async () => {
    const root = makeRepo();

    // Head commit: rename the export, leave the importer alone.
    write(root, 'src/lib.ts', 'export const formatDateValue = (value: Date): string => String(value);\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '--quiet', '-m', 'rename formatDate without updating its importer']);

    const broken = await capture([root, '--base', 'HEAD~1']);
    assert.equal(broken.code, 1, broken.out);
    assert.match(broken.out, /WILL BREAK \(1\)/);
    assert.match(broken.out, /src\/user\.ts:1 \[export\]/);
    assert.match(broken.out, /no longer exports it/);
    assert.match(broken.out, /VERDICT: 1 proven break\(s\)\. Exit 1\./);

    // Next commit: update the importer. The same range now proves nothing.
    write(
      root,
      'src/user.ts',
      'import { formatDateValue } from "./lib";\nexport const stamp = (value: Date): string => formatDateValue(value);\n'
    );
    git(root, ['add', '-A']);
    git(root, ['commit', '--quiet', '-m', 'update the importer']);

    const clean = await capture([root, '--base', 'HEAD~1']);
    assert.equal(clean.code, 0, clean.out);
    assert.match(clean.out, /WILL BREAK \(0\)/);
    assert.match(clean.out, /VERDICT: nothing in the changed surface breaks a consumer in this scan\. Exit 0\./);
  });

  it('refuses a directory that is not a git repository, and an unknown ref', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'faultgraph-check-plain-'));
    tempDirs.push(plain);
    write(plain, 'a.ts', 'export const a = 1;\n');
    assert.equal((await capture([plain, '--base', 'HEAD'])).code, 3);

    const repo = makeRepo();
    assert.equal((await capture([repo, '--base', 'no-such-ref'])).code, 3);
    assert.equal((await capture([repo])).code, 2);
  });
});
