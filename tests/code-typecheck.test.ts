import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { typeCheckCone, typeCheckText, reverseCone } from '../src/code/typecheck.js';
import { defaultGraphLimits, CODEGRAPH_SCHEMA, CODE_EXTRACTOR_NAME } from '../src/code/limits.js';
import type { CodeGraph, CodeGraphEdge, CodeGraphFile } from '../src/code/types.js';

function file(id: string): CodeGraphFile {
  return { id, ext: '.ts', bytes: 10, lines: 1, parse_errors: 0, digest: '0123456789abcdef' };
}

function graphOf(ids: string[], edges: CodeGraphEdge[]): CodeGraph {
  return {
    schema: CODEGRAPH_SCHEMA,
    graph_id: 'cg-000000000000',
    root_label: 'tmp',
    scanned_at: '1970-01-01T00:00:00.000Z',
    source: { kind: 'local-folder' },
    extractor: { name: CODE_EXTRACTOR_NAME, version: '0.1.0', typescript: '5.9.3', node: 'v20.20.2' },
    config: {
      tsconfig: 'tsconfig.json',
      tsconfig_errors: [],
      paths_aliases_applied: true,
      project_references_not_followed: [],
      workspaces_detected: false,
      workspace_packages: [],
    },
    files: ids.map(file),
    edges,
    external: [],
    unresolved: [],
    warnings: [],
    limits: defaultGraphLimits(),
    stats: {
      files: ids.length,
      edges: edges.length,
      type_only_edges: 0,
      dynamic_edges: 0,
      computed_dynamic: 0,
      unresolved: 0,
      parse_error_files: 0,
      declaration_imports: 0,
      json_imports: 0,
      truncated: false,
    },
  } as unknown as CodeGraph;
}

function makeProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-typecheck-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: 'es2022',
        module: 'nodenext',
        moduleResolution: 'nodenext',
      },
    })
  );
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'export function f(x: string): string { return x; }\n');
  // The error that belongs to this change: a caller inside the cone passes the wrong type.
  fs.writeFileSync(
    path.join(root, 'src/b.ts'),
    "import { f } from './a.js';\nexport const y = f(1);\n"
  );
  // A pre-existing error outside the cone. It must not be reported.
  fs.writeFileSync(path.join(root, 'src/unrelated.ts'), 'export const n: number = "not a number";\n');
  return root;
}

describe('T24 sliced type check on the reverse-dependency cone', () => {
  it('reports an error inside the cone and ignores one outside it', () => {
    const root = makeProject();
    const graph = graphOf(
      ['src/a.ts', 'src/b.ts', 'src/unrelated.ts'],
      [{ from: 'src/b.ts', to: 'src/a.ts', kind: 'import', type_only: false, line: 1 }]
    );

    const cone = reverseCone(graph, ['src/a.ts']);
    assert.deepEqual(cone.files, ['src/a.ts', 'src/b.ts']);
    assert.equal(cone.truncated, false);

    const result = typeCheckCone(root, graph, ['src/a.ts']);
    assert.deepEqual(result.checked_files, ['src/a.ts', 'src/b.ts']);
    assert.equal(result.diagnostics.length, 1, JSON.stringify(result.diagnostics));
    assert.equal(result.diagnostics[0].file, 'src/b.ts');
    assert.equal(result.diagnostics[0].code, 2345);
    assert.match(result.diagnostics[0].message, /string/);

    // The unrelated file has a real error; the slice is why it is not in the answer.
    assert.equal(result.diagnostics.some((d) => d.file === 'src/unrelated.ts'), false);

    const text = typeCheckText(result, ['src/a.ts']);
    assert.match(text, /TYPE CHECK \(reverse cone of src\/a\.ts\)/);
    assert.match(text, /cone: 2 file\(s\)/);
    assert.match(text, /src\/b\.ts:2:20 TS2345/);
    assert.match(text, /BOUNDARY: only the files that import the changed files are checked/);
  });

  it('says when the cone had to be capped instead of silently cutting it', () => {
    const root = makeProject();
    const graph = graphOf(
      ['src/a.ts', 'src/b.ts', 'src/unrelated.ts'],
      [{ from: 'src/b.ts', to: 'src/a.ts', kind: 'import', type_only: false, line: 1 }]
    );
    const capped = reverseCone(graph, ['src/a.ts'], { maxFiles: 1 });
    assert.equal(capped.truncated, true);
    assert.match(String(capped.truncationReason), /exceeds the 1-file cap/);
    assert.deepEqual(capped.files, ['src/a.ts']);
  });
});
