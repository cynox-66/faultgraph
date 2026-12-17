import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkExitCode, checkGraphs } from '../src/code/check.js';
import type { CodeGraph, CodeGraphFile, ModuleExport, ModuleImport } from '../src/code/types.js';

function file(
  id: string,
  exports: ModuleExport[],
  imports: ModuleImport[] = [],
  extra: Partial<CodeGraphFile> = {}
): CodeGraphFile {
  return {
    id,
    ext: '.ts',
    bytes: 10,
    lines: 1,
    parse_errors: 0,
    digest: extra.digest ?? 'aaaaaaaaaaaaaaaa',
    module: { exports, imports, namespace_accesses: [], namespace_escapes: false },
    ...extra,
  };
}

function graph(
  files: CodeGraphFile[],
  edges: Array<[string, string, number]>,
  unresolved: Array<[string, string, number]> = []
): CodeGraph {
  return {
    files,
    edges: edges.map(([from, to, line]) => ({ from, to, kind: 'import', type_only: false, line })),
    unresolved: unresolved.map(([from, specifier, line]) => ({
      from,
      specifier,
      class: 'relative',
      line,
    })),
    stats: { files: files.length, edges: edges.length, unresolved: unresolved.length, truncated: false },
  } as unknown as CodeGraph;
}

const exported = (name: string, signature: string): ModuleExport => ({
  name,
  kind: 'local',
  type_only: false,
  line: 1,
  signature,
});

const named = (specifier: string, imported: string, line: number): ModuleImport => ({
  specifier,
  form: 'named',
  imported,
  local: imported,
  type_only: false,
  line,
});

describe('check --base verdicts', () => {
  it('proves a break when a removed export is still imported, and stays quiet when the importer was updated', () => {
    const base = graph(
      [
        file('src/lib.ts', [exported('formatDate', 'formatDate = (d: Date) => string')]),
        file('src/user.ts', [], [named('./lib', 'formatDate', 1)]),
      ],
      [['src/user.ts', 'src/lib.ts', 1]]
    );
    const head = graph(
      [
        file('src/lib.ts', [exported('formatDateValue', 'formatDateValue = (d: Date) => string')], [], {
          digest: 'bbbbbbbbbbbbbbbb',
        }),
        file('src/user.ts', [], [named('./lib', 'formatDate', 1)]),
      ],
      [['src/user.ts', 'src/lib.ts', 1]]
    );
    const report = checkGraphs(base, head);
    const proven = report.findings.filter((f) => f.verdict === 'will_break');
    assert.equal(proven.length, 1);
    assert.equal(proven[0].file, 'src/user.ts');
    assert.equal(proven[0].binding, 'formatDate');
    assert.match(proven[0].reason, /no longer exports it/);
    assert.equal(checkExitCode(report), 1);

    const updatedHead = graph(
      [
        file('src/lib.ts', [exported('formatDateValue', 'formatDateValue = (d: Date) => string')]),
        file('src/user.ts', [], [named('./lib', 'formatDateValue', 1)]),
      ],
      [['src/user.ts', 'src/lib.ts', 1]]
    );
    assert.equal(checkGraphs(base, updatedHead).findings.length, 0);
  });

  it('proves a break when a removed file is still imported, and reports a changed signature as unproven', () => {
    const base = graph(
      [
        file('src/misc.ts', [exported('misc', 'misc = 1')]),
        file('src/app.ts', [], [named('./misc', 'misc', 3)]),
        file('src/rate.ts', [exported('rate', 'rate = (n: number) => number')]),
        file('src/caller.ts', [], [named('./rate', 'rate', 2)]),
      ],
      [
        ['src/app.ts', 'src/misc.ts', 3],
        ['src/caller.ts', 'src/rate.ts', 2],
      ]
    );
    const head = graph(
      [
        file('src/app.ts', [], [named('./misc', 'misc', 3)]),
        file('src/rate.ts', [exported('rate', 'rate = (n: number, scale: number) => number')]),
        file('src/caller.ts', [], [named('./rate', 'rate', 2)]),
      ],
      [['src/caller.ts', 'src/rate.ts', 2]],
      [['src/app.ts', './misc', 3]]
    );
    const report = checkGraphs(base, head);
    assert.deepEqual(report.removed_files, ['src/misc.ts']);
    const removed = report.findings.find((f) => f.family === 'import');
    assert.ok(removed);
    assert.equal(removed.verdict, 'will_break');
    assert.equal(removed.file, 'src/app.ts');
    assert.equal(removed.line, 3);
    const changed = report.findings.find((f) => f.family === 'export');
    assert.ok(changed);
    assert.equal(changed.verdict, 'check');
    assert.equal(checkExitCode(report), 1);
  });

  it('exits 6 rather than 0 when it cannot prove the change safe, and 0 only when nothing is outstanding', () => {
    const base = graph([file('a.ts', [exported('a', 'a = 1')])], []);
    const head = graph([file('a.ts', [exported('a', 'a = 1')])], []);
    const clean = checkGraphs(base, head);
    assert.equal(clean.findings.length, 0);
    assert.equal(clean.abstentions.length, 0);
    assert.equal(checkExitCode(clean), 0);

    const withUnresolved = graph([file('a.ts', [exported('a', 'a = 1')])], [], [['a.ts', 'left-pad', 1]]);
    const abstained = checkGraphs(base, withUnresolved);
    assert.equal(abstained.findings.length, 0);
    assert.equal(abstained.abstentions.length, 1);
    assert.equal(checkExitCode(abstained), 6);
  });
});
