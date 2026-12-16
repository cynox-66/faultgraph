import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readColumnMap, soleTableFor } from '../src/code/sql.js';

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-colmap-'));
  for (const [name, body] of Object.entries(files)) {
    const abs = path.join(root, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  return root;
}

describe('the column map read from migrations', () => {
  it('reads every column of a table written on one line, and skips its constraints', () => {
    const root = fixture({
      '001-init.ts': 'sql`CREATE TABLE "assets" ("id" uuid NOT NULL, "ownerId" uuid, "amount" numeric(10,2), CONSTRAINT "pk" PRIMARY KEY ("id"));`',
    });
    const map = readColumnMap(root);
    assert.deepEqual([...(map.column.get('ownerid') ?? [])], ['assets']);
    assert.deepEqual([...(map.column.get('amount') ?? [])], ['assets']);
    assert.equal(map.column.has('constraint'), false);
  });

  it('follows ADD COLUMN, DROP COLUMN and a table renamed in its SQL', () => {
    const root = fixture({
      '001-init.ts': 'CREATE TABLE "assets" ("id" uuid, "gone" text);',
      '002-more.ts': 'ALTER TABLE "assets" ADD COLUMN "deletedAt" timestamp;\nALTER TABLE "assets" DROP COLUMN "gone";\nALTER TABLE "assets" RENAME TO "asset";',
    });
    const map = readColumnMap(root);
    assert.deepEqual([...(map.column.get('deletedat') ?? [])], ['asset']);
    assert.equal(map.column.has('gone'), false);
    assert.deepEqual([...(map.column.get('id') ?? [])], ['asset']);
  });

  it('follows a rename written as a pair in a data structure and interpolated into the SQL', () => {
    const root = fixture({
      '001-init.ts': 'CREATE TABLE "albums" ("id" uuid, "ownerId" uuid);',
      '002-standardise.ts': [
        'const tables = [',
        "  { oldName: 'albums', newName: 'album' },",
        '];',
        'for (const { oldName, newName } of tables) {',
        '  await sql.raw(`ALTER TABLE "${oldName}" RENAME TO "${newName}"`).execute(db);',
        '}',
      ].join('\n'),
    });
    const map = readColumnMap(root);
    assert.deepEqual([...(map.column.get('ownerid') ?? [])], ['album']);
  });

  it('attributes a bare column to the one table in the block that declares it', () => {
    const root = fixture({ '001-init.ts': 'CREATE TABLE "asset" ("ownerId" uuid);\nCREATE TABLE "asset_exif" ("latitude" double);' });
    const map = readColumnMap(root);
    assert.equal(soleTableFor(map, ['asset', 'asset_exif'], 'ownerId'), 'asset');
    assert.equal(soleTableFor(map, ['asset', 'asset_exif'], 'unknownColumn'), null);
  });
});
