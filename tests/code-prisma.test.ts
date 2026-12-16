import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prismaFieldReaders, readPrismaSchemas } from '../src/code/prisma.js';

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-prisma-'));
  for (const [name, body] of Object.entries(files)) {
    const abs = path.join(root, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  return root;
}

const SCHEMA = `model EmailAccount {
  id        String  @id
  signature String?
}
`;

describe('the Prisma schema as a declaration', () => {
  it('records the model, the field and whether the field maps to a different column', () => {
    const root = fixture({ 'prisma/schema.prisma': SCHEMA });
    const [schema] = readPrismaSchemas(root);
    const model = schema?.models.find((m) => m.name === 'EmailAccount');
    const field = model?.fields.find((f) => f.name === 'signature');
    assert.equal(field?.type, 'String');
    assert.equal(field?.optional, true);
    assert.equal(field?.map, null);
  });
});

describe('the Prisma field reader', () => {
  it('reads a select inside a client call, a shorthand payload and a const-built select', () => {
    const root = fixture({
      'prisma/schema.prisma': SCHEMA,
      'src/a.ts': 'await prisma.emailAccount.findMany({ select: { signature: true } });\n',
      'src/b.ts': 'await prisma.emailAccount.update({ data: { signature } });\n',
      'src/c.ts': 'const base = { signature: true };\nawait prisma.emailAccount.findMany({ select: base });\n',
    });
    const readers = prismaFieldReaders(root, 'EmailAccount', 'signature');
    assert.deepEqual(readers.files.map((f) => f.file), ['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('reads a select attributed by its Prisma type, with no client call in the file', () => {
    const root = fixture({
      'prisma/schema.prisma': SCHEMA,
      'src/raw-select.ts': [
        'const accountSelect = {',
        '  id: true,',
        '  signature: true,',
        '} satisfies Prisma.EmailAccountSelect;',
        '',
      ].join('\n'),
    });
    const readers = prismaFieldReaders(root, 'EmailAccount', 'signature');
    assert.deepEqual(readers.files.map((f) => f.file), ['src/raw-select.ts']);
    assert.ok(readers.files[0]?.reads[0]?.shape.startsWith('Prisma.EmailAccount literal'));
  });

  it('does not attribute the same literal to a different model', () => {
    const root = fixture({
      'prisma/schema.prisma': SCHEMA,
      'src/other.ts': 'const s = { signature: true } satisfies Prisma.UserSelect;\n',
    });
    const readers = prismaFieldReaders(root, 'EmailAccount', 'signature');
    assert.deepEqual(readers.files, []);
  });

  it('does not read a test description of a call as a read', () => {
    const root = fixture({
      'prisma/schema.prisma': SCHEMA,
      'src/d.test.ts': 'expect.objectContaining({ select: { signature: true } });\n',
    });
    const readers = prismaFieldReaders(root, 'EmailAccount', 'signature');
    assert.deepEqual(readers.files, []);
  });
});
