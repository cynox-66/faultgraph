import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readersOfColumn, scanSql, splitSqlFile } from '../src/code/sql.js';

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-sql-'));
  for (const [name, body] of Object.entries(files)) {
    const abs = path.join(root, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  return root;
}

describe('the SQL statement splitter', () => {
  it('keeps a statement that carries its own comment', () => {
    const text = [
      '-- AssetRepository.deleteMetadataByKey',
      'delete from "asset_metadata"',
      '-- the key is unique per asset',
      'where',
      '  "assetId" = $1',
      '',
      '-- AssetRepository.count',
      'select count(*) from "asset"',
      '',
    ].join('\n');
    const chunks = splitSqlFile(text);
    assert.equal(chunks.length, 2);
    assert.match(chunks[0]?.text ?? '', /asset_metadata/);
    assert.match(chunks[0]?.text ?? '', /"assetId" = \$1/);
    assert.match(chunks[1]?.text ?? '', /count\(\*\)/);
  });

  it('starts a new statement only where the next line begins one', () => {
    const text = ['-- A', 'select 1', '-- B', 'from "asset"', ''].join('\n');
    const chunks = splitSqlFile(text);
    // `from` does not begin a statement, so the comment stays inside it.
    assert.equal(chunks.length, 1);
  });
});

describe('reading a column out of a parse tree', () => {
  it('reads a column a statement writes, not only the ones it selects', async () => {
    const root = fixture({
      'queries/asset.sql': [
        '-- AssetRepository.trash',
        'update "asset"',
        'set',
        '  "deletedAt" = $1',
        'where',
        '  "id" = $2',
        '',
        '-- AssetRepository.create',
        'insert into',
        '  "asset" ("id", "deletedAt")',
        'values',
        '  ($1, $2)',
        '',
      ].join('\n'),
    });
    const scan = await scanSql(root);
    assert.equal(scan.unparsed, 0);
    const readers = readersOfColumn(scan, 'asset', 'deletedAt');
    assert.deepEqual(
      readers.files.map((f) => f.file),
      ['queries/asset.sql']
    );
  });

  it('cuts a transaction block into the statements inside it', async () => {
    const root = fixture({
      'queries/asset.sql': [
        '-- AssetRepository.restoreAll',
        'begin',
        'update "asset"',
        'set',
        '  "deletedAt" = $1',
        'where',
        '  "id" in ($2)',
        'commit',
        '',
      ].join('\n'),
    });
    const scan = await scanSql(root);
    assert.equal(scan.unparsed, 0);
    const readers = readersOfColumn(scan, 'asset', 'deletedAt');
    assert.equal(readers.files.length, 1);
  });

  it('answers check these, not not affected, for a bare column in a join', async () => {
    const root = fixture({
      'queries/map.sql': [
        '-- MapRepository.get',
        'select',
        '  "asset_exif"."latitude"',
        'from',
        '  "asset"',
        '  inner join "asset_exif" on "asset"."id" = "asset_exif"."assetId"',
        'where',
        '  "ownerId" in ($1)',
        '',
      ].join('\n'),
    });
    const scan = await scanSql(root);
    const readers = readersOfColumn(scan, 'asset', 'ownerId');
    assert.equal(readers.files.length, 0);
    assert.deepEqual(
      readers.ambiguous.map((a) => a.file),
      ['queries/map.sql']
    );
  });
});
