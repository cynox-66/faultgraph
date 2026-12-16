import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importersOfSubpath, judgeKeyRemoval, keyScanSummary, readersOfKey, scanKeys } from '../src/code/keys.js';

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-keys-'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return root;
}

const FIXTURE = {
  '.env.example': 'DATABASE_URL=postgres://x\nSMTP_HOST=mail\n',
  'apps/web/lib/env/server-schema.ts':
    'export const SERVER_ENV_SCHEMA = {\n  DATABASE_URL: z.url(),\n  SMTP_HOST: z.string().optional(),\n};\n',
  'apps/web/lib/constants.ts': 'export const SMTP_HOST = env.SMTP_HOST;\n',
  'apps/web/lib/mail.ts': 'const host = process.env.SMTP_HOST;\nconst url = process.env["DATABASE_URL"];\n',
  'apps/web/lib/dynamic.ts': 'const key = someName();\nconst v = process.env[key];\n',
  'apps/web/lib/constant-key.ts': 'const key = "SMTP_HOST";\nconst v = process.env[key];\n',
  'packages/ui/package.json': JSON.stringify({ name: '@acme/ui', exports: { './styles': './styles/index.ts' } }),
  'packages/ui/styles/index.ts': 'export const s = 1;\n',
  'apps/web/app/page.tsx': "import { s } from '@acme/ui/styles';\nexport const p = s;\n",
};

describe('key scan', () => {
  it('finds declared keys from dotenv files and schema modules', () => {
    const root = project(FIXTURE);
    try {
      const scan = scanKeys(root);
      const keys = new Set(scan.declared.map((d) => d.key));
      assert.ok(keys.has('DATABASE_URL'));
      assert.ok(keys.has('SMTP_HOST'));
      assert.ok(scan.declared.some((d) => d.kind === 'dotenv'));
      assert.ok(scan.declared.some((d) => d.kind === 'schema'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds every read site with its line and form', () => {
    const root = project(FIXTURE);
    try {
      const scan = scanKeys(root);
      const reads = readersOfKey(scan, 'SMTP_HOST');
      const forms = new Set(reads.map((r) => r.form));
      assert.ok(forms.has('typed-env'));
      assert.ok(forms.has('process.env'));
      assert.ok(reads.every((r) => r.line >= 1));
      assert.equal(readersOfKey(scan, 'DATABASE_URL').some((r) => r.form === 'process.env.index'), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves a computed key to a string constant in the same file, and invents nothing beyond that', () => {
    const root = project(FIXTURE);
    try {
      const scan = scanKeys(root);
      // `const key = "SMTP_HOST"; process.env[key]` is a read of SMTP_HOST, and
      // the scan follows it now.
      assert.equal(readersOfKey(scan, 'SMTP_HOST').some((r) => r.file === 'apps/web/lib/constant-key.ts'), true);
      // `process.env[key]` where the name is not a constant in the file stays
      // unknown, and is stated as a limit rather than guessed at.
      assert.equal(readersOfKey(scan, 'SMTP_HOST').some((r) => r.file === 'apps/web/lib/dynamic.ts'), false);
      assert.ok(scan.limits.some((l) => /name this scan cannot resolve/.test(l)));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('maps a published subpath to the files that import it', () => {
    const root = project(FIXTURE);
    try {
      const scan = scanKeys(root);
      const importers = importersOfSubpath(scan, 'styles');
      assert.equal(importers.length, 1);
      assert.equal(importers[0]?.file, 'apps/web/app/page.tsx');
      assert.equal(importers[0]?.specifier, '@acme/ui/styles');
      assert.equal(importers[0]?.package_json, 'packages/ui/package.json');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('decides a raw read from the other edge: a shipped .env keeps the variable', () => {
    const root = project({
      '.env': 'SMTP_HOST=mail.internal\n',
      'apps/web/lib/env/server-schema.ts': 'export const S = {\n  SMTP_HOST: z.string(),\n};\n',
      'apps/web/lib/mail.ts': 'const host = process.env.SMTP_HOST;\n',
    });
    try {
      const scan = scanKeys(root);
      const verdict = judgeKeyRemoval(scan, 'SMTP_HOST', 'schema-and-environment');
      assert.equal(verdict.verdict, 'raw-reads-survive');
      assert.deepEqual(verdict.declared_in_shipped_dotenv, ['.env']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('breaks a raw read when no dotenv file sets the key', () => {
    const root = project({
      '.env': 'OTHER_KEY=x\n',
      'apps/web/lib/env/server-schema.ts': 'export const S = {\n  SMTP_HOST: z.string(),\n};\n',
      'apps/web/lib/mail.ts': 'const host = process.env.SMTP_HOST;\n',
    });
    try {
      assert.equal(judgeKeyRemoval(scanKeys(root), 'SMTP_HOST', 'schema-and-environment').verdict, 'raw-reads-break');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('abstains when the key is only documented, or the repository ships no environment', () => {
    const documented = project({
      '.env.example': 'SMTP_HOST=mail\n',
      'apps/web/lib/env/server-schema.ts': 'export const S = {\n  SMTP_HOST: z.string(),\n};\n',
    });
    const platform = project({
      'apps/web/lib/env/server-schema.ts': 'export const S = {\n  SMTP_HOST: z.string(),\n};\n',
    });
    try {
      const a = judgeKeyRemoval(scanKeys(documented), 'SMTP_HOST', 'schema-and-environment');
      assert.equal(a.verdict, 'unknown');
      assert.match(a.reason, /documents it rather than setting it/);
      const b = judgeKeyRemoval(scanKeys(platform), 'SMTP_HOST', 'schema-and-environment');
      assert.equal(b.verdict, 'unknown');
      assert.match(b.reason, /no keys at all|ships no \.env file/);
    } finally {
      fs.rmSync(documented, { recursive: true, force: true });
      fs.rmSync(platform, { recursive: true, force: true });
    }
  });

  it('never abstains on a schema-only change: the environment is untouched', () => {
    const root = project({
      '.env.example': 'SMTP_HOST=mail\n',
      'apps/web/lib/env/server-schema.ts': 'export const S = {\n  SMTP_HOST: z.string(),\n};\n',
      'apps/web/lib/mail.ts': 'const host = process.env.SMTP_HOST;\n',
    });
    try {
      const scan = scanKeys(root);
      const verdict = judgeKeyRemoval(scan, 'SMTP_HOST', 'schema-only');
      assert.equal(verdict.verdict, 'raw-reads-survive');
      assert.match(verdict.reason, /schema only/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a file with no path alias and no schema as empty rather than throwing', () => {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      const scan = scanKeys(root);
      assert.equal(scan.declared.length, 0);
      assert.equal(scan.reads.length, 0);
      assert.equal(scan.config.length, 0);
      assert.ok(keyScanSummary(scan).includes('declared keys: 0'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
