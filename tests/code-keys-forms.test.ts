import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readersOfKey, scanKeys } from '../src/code/keys.js';

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-keys-'));
  for (const [name, body] of Object.entries(files)) {
    const abs = path.join(root, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  return root;
}

describe('env reads the scan used to miss', () => {
  it('reads a destructured typed env, including an aliased entry', () => {
    const root = fixture({
      'apps/web/lib/authzed/client.ts': [
        'const { AUTHZED_ENDPOINT: endpoint, AUTHZED_TOKEN, not_a_key } = env;',
        '',
      ].join('\n'),
    });
    const scan = scanKeys(root);
    const readers = readersOfKey(scan, 'AUTHZED_TOKEN').map((r) => r.file);
    assert.deepEqual(readers, ['apps/web/lib/authzed/client.ts']);
    assert.deepEqual(readersOfKey(scan, 'AUTHZED_ENDPOINT').map((r) => r.form), ['typed-env.destructured']);
    assert.deepEqual(readersOfKey(scan, 'not_a_key'), []);
  });

  it('reads a destructured process.env', () => {
    const root = fixture({ 'src/env.ts': 'const { DATABASE_URL, PORT = "3000" } = process.env;\n' });
    const scan = scanKeys(root);
    assert.deepEqual(readersOfKey(scan, 'DATABASE_URL').map((r) => r.form), ['process.env.destructured']);
    assert.deepEqual(readersOfKey(scan, 'PORT').map((r) => r.form), ['process.env.destructured']);
  });

  it('resolves a computed key to a string constant in the same file, and leaves the rest unknown', () => {
    const root = fixture({
      'src/a.ts': 'const NAME = "SMTP_HOST";\nconst v = process.env[NAME];\n',
      'src/b.ts': 'const v = process.env[whatever];\n',
    });
    const scan = scanKeys(root);
    assert.deepEqual(readersOfKey(scan, 'SMTP_HOST').map((r) => `${r.file}:${r.form}`), [
      'src/a.ts:process.env.computed',
    ]);
    assert.ok(scan.limits.some((l) => /name this scan cannot resolve/.test(l)));
  });
});

describe('a module named inside a test mock is a config edge', () => {
  it('counts vi.mock and jest.mock specifiers against a published subpath', () => {
    const root = fixture({
      'packages/ui/package.json': JSON.stringify({ name: '@acme/ui', exports: { './styles': './styles.css' } }),
      'apps/web/test-setup.ts': 'vi.mock("@acme/ui/styles", () => ({}));\n',
      'apps/web/other.test.tsx': 'jest.mock("@acme/ui/styles");\n',
      'apps/web/plain.ts': 'import "@acme/ui/styles";\n',
    });
    const scan = scanKeys(root);
    const files = scan.config.filter((c) => c.subpath === './styles').map((c) => c.file).sort();
    assert.deepEqual(files, ['apps/web/other.test.tsx', 'apps/web/plain.ts', 'apps/web/test-setup.ts']);
  });
});
