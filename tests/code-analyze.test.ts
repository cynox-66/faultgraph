import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  codeReachBrief,
  coverageSummary,
  cycles,
  hubs,
  importedBy,
  imports,
  REACH_CONDITION_LINE,
  reachBuckets,
  symbolReach,
  diffModules,
  diffText,
  reviewList,
} from '../src/code/analyze.js';
import { nodeFs, type ScanFs } from '../src/code/fs.js';
import { defaultGraphLimits, CODEGRAPH_SCHEMA, CODE_EXTRACTOR_NAME } from '../src/code/limits.js';
import { scanCodebase } from '../src/code/scan.js';
import { extractSourceReferences } from '../src/code/extract.js';
import type { CodeGraph, CodeGraphEdge, CodeGraphFile } from '../src/code/types.js';
import { computeCodeGraphId, validateCodeGraph } from '../src/code/validate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function buildSyntheticGraph(
  fileIds: string[],
  edges: CodeGraphEdge[],
  extra?: Partial<CodeGraph>
): CodeGraph {
  const files: CodeGraphFile[] = [...fileIds].sort().map((id) => ({
    id,
    ext: '.ts',
    bytes: 50,
    lines: 2,
    digest: '0123456789abcdef',
    parse_errors: 0,
  }));
  const sortedEdges = [...edges].sort((a, b) =>
    a.from !== b.from
      ? a.from < b.from ? -1 : 1
      : a.to !== b.to
        ? a.to < b.to ? -1 : 1
        : a.line - b.line
  );
  const unresolved = extra?.unresolved ?? [];
  const base: Omit<CodeGraph, 'graph_id'> = {
    schema: CODEGRAPH_SCHEMA,
    root_label: extra?.root_label ?? 'synthetic',
    scanned_at: '1970-01-01T00:00:00.000Z',
    source: { kind: 'local-folder' },
    extractor: {
      name: CODE_EXTRACTOR_NAME,
      version: '0.1.0',
      typescript: '5.9.3',
      node: 'v20.20.2',
    },
    config: extra?.config ?? {
      tsconfig: 'tsconfig.json',
      paths_aliases_applied: true,
      tsconfig_errors: [],
      project_references_not_followed: [],
      workspaces_detected: false,
      workspace_packages: [],
    },
    files,
    edges: sortedEdges,
    external: extra?.external ?? [],
    unresolved,
    skipped: extra?.skipped ?? {
      symlinks: 0,
      over_file_cap: 0,
      declaration_files: 0,
      unsupported_names: 0,
      unsupported: [],
    },
    stats: {
      files: files.length,
      edges: sortedEdges.length,
      type_only_edges: sortedEdges.filter((e) => e.type_only).length,
      dynamic_edges: sortedEdges.filter((e) => e.kind === 'dynamic-import').length,
      computed_dynamic: unresolved.filter((u) => u.class === 'computed-dynamic').length,
      unresolved: unresolved.length,
      declaration_imports: 0,
      json_imports: 0,
      parse_error_files: 0,
      truncated: extra?.stats?.truncated ?? false,
    },
    warnings: extra?.warnings ?? [],
    limits: defaultGraphLimits(),
  };

  return {
    ...base,
    graph_id: computeCodeGraphId(base),
  };
}

describe('T21 Codebase analysis, iterative Tarjan, determinism, validator & reproducible sample', () => {
  it('diffs the export surface across two scans: rename, removal and signature change', () => {
    const build = (sources: Record<string, string>): CodeGraph => {
      const modules = new Map<string, ReturnType<typeof extractSourceReferences>['summary']>();
      for (const [id, text] of Object.entries(sources)) {
        modules.set(id, extractSourceReferences(id, text).summary);
      }
      const resolve = (spec: string): string => `src/${spec.replace(/^\.\//, '').replace(/\.js$/, '.ts')}`;
      const edges: CodeGraphEdge[] = [];
      for (const [id, mod] of modules) {
        for (const imp of mod.imports) {
          edges.push({ from: id, to: resolve(imp.specifier), kind: 'import', type_only: imp.type_only, line: imp.line });
        }
      }
      const g = buildSyntheticGraph(Object.keys(sources), edges);
      g.files = g.files.map((f) => ({ ...f, module: modules.get(f.id) }));
      return g;
    };

    const consumer = ["import { formatDate, loadConfig, unused } from './format.js';", 'export const a = formatDate("x");'].join('\n');

    const oldGraph = build({
      'src/format.ts': [
        'export function formatDate(x: string): string { return x; }',
        'export function loadConfig(): void {}',
      ].join('\n'),
      'src/app.ts': consumer,
    });

    const renamed = build({
      'src/format.ts': [
        'export function fmt(x: string): string { return x; }',
        'export function loadConfig(): void {}',
      ].join('\n'),
      'src/app.ts': consumer,
    });
    const renamedDiff = diffModules(oldGraph, renamed);
    assert.deepEqual(
      renamedDiff.changes.map((c) => [c.file, c.kind, c.name, c.to]),
      [['src/format.ts', 'renamed', 'formatDate', 'fmt']]
    );

    const removed = build({
      'src/format.ts': ['export function loadConfig(): void {}'].join('\n'),
      'src/app.ts': consumer,
    });
    const removedDiff = diffModules(oldGraph, removed);
    assert.deepEqual(
      removedDiff.changes.map((c) => [c.kind, c.name]),
      [['removed', 'formatDate']]
    );
    // The text form carries the old name's references, because that is what a rename breaks.
    const text = diffText(oldGraph, removed);
    assert.match(text, /EXPORT SURFACE DIFF/);
    assert.match(text, /src\/format\.ts: removed formatDate/);
    assert.match(text, /references to the old name: 1 file\(s\) \(direct 1, reexported 0, type-only 0\)/);
    assert.match(text, /BOUNDARY: export names and declaration text only/);

    const signatureChanged = build({
      'src/format.ts': [
        'export function formatDate(x: string, y: number): string { return x; }',
        'export function loadConfig(): void {}',
      ].join('\n'),
      'src/app.ts': consumer,
    });
    const sigDiff = diffModules(oldGraph, signatureChanged);
    assert.deepEqual(
      sigDiff.changes.map((c) => [c.kind, c.name]),
      [['changed', 'formatDate']]
    );

    // A file only in one scan is reported as such, not as a pile of export changes.
    const withExtra = build({
      'src/format.ts': ['export function loadConfig(): void {}'].join('\n'),
      'src/app.ts': consumer,
      'src/new.ts': ['export const fresh = 1;'].join('\n'),
    });
    const extraDiff = diffModules(oldGraph, withExtra);
    assert.deepEqual(extraDiff.only_in_new, ['src/new.ts']);
  });

  it('traces one exported symbol through barrels, an aliased default import and a namespace import', () => {
    const sources: Record<string, string> = {
      'src/format.ts': [
        'export function formatDate(): string { return ""; }',
        'export type Options = { a: string };',
        'export default function main(): void {}',
      ].join('\n'),
      'src/barrel.ts': [
        "export { formatDate as fmt } from './format.js';",
        "export * from './format.js';",
      ].join('\n'),
      'src/direct.ts': ["import { formatDate } from './format.js';", 'export const x = formatDate();'].join('\n'),
      'src/alias.ts': ["import main from './format.js';", 'export const y = main();'].join('\n'),
      'src/ns.ts': ["import * as f from './format.js';", 'export const z = f.formatDate();'].join('\n'),
      'src/typeuser.ts': ["import type { Options } from './format.js';", "export const o: Options = { a: '' };"].join('\n'),
      'src/app.ts': ["import { fmt } from './barrel.js';", 'export const q = fmt();'].join('\n'),
    };

    const modules = new Map<string, ReturnType<typeof extractSourceReferences>['summary']>();
    for (const [id, text] of Object.entries(sources)) {
      modules.set(id, extractSourceReferences(id, text).summary);
    }

    const resolve = (spec: string): string => `src/${spec.replace(/^\.\//, '').replace(/\.js$/, '.ts')}`;
    const edges: CodeGraphEdge[] = [];
    for (const [id, mod] of modules) {
      for (const imp of mod.imports) {
        edges.push({ from: id, to: resolve(imp.specifier), kind: 'import', type_only: imp.type_only, line: imp.line });
      }
      for (const exp of mod.exports) {
        if (!exp.from) continue;
        edges.push({ from: id, to: resolve(exp.from), kind: 'export-from', type_only: exp.type_only, line: exp.line });
      }
    }

    const g = buildSyntheticGraph(Object.keys(sources), edges);
    g.files = g.files.map((f) => ({ ...f, module: modules.get(f.id) }));

    // A named export, referenced directly, through a namespace, and through a barrel.
    const named = symbolReach(g, 'src/format.ts', 'formatDate');
    const byFile = new Map(named.entries.map((e) => [e.file, e]));
    assert.equal(byFile.get('src/direct.ts')?.reason, 'direct');
    assert.equal(byFile.get('src/ns.ts')?.reason, 'direct', 'namespace access f.formatDate() counts as a reference');
    assert.equal(byFile.get('src/barrel.ts')?.reason, 'reexported', 'the barrel re-exports it, so it is a hop, not a consumer');
    assert.equal(byFile.get('src/app.ts')?.reason, 'reexported', 'a consumer of the barrel is reached through the re-export');
    assert.deepEqual(byFile.get('src/app.ts')?.via, ['src/format.ts', 'src/barrel.ts', 'src/app.ts']);
    assert.equal(byFile.has('src/alias.ts'), false, 'a default import is not a reference to a named export');

    // A default export imported under another name is still that default.
    const dflt = symbolReach(g, 'src/format.ts', 'default');
    assert.deepEqual(dflt.entries.map((e) => [e.file, e.reason]), [['src/alias.ts', 'direct']]);

    // A type-only import is a type-check link, not a runtime one.
    const typed = symbolReach(g, 'src/format.ts', 'Options');
    assert.deepEqual(typed.entries.map((e) => [e.file, e.reason]), [
      ['src/barrel.ts', 'reexported'],
      ['src/typeuser.ts', 'type-only'],
    ]);

    // The only cap is the budget, and it says so.
    const capped = symbolReach(g, 'src/format.ts', 'formatDate', { maxVisited: 1 });
    assert.equal(capped.truncated, true);
    assert.match(String(capped.truncation_reason), /symbol budget/);
  });

  it('classifies reach into breaks / downstream / no path, and states the condition the buckets depend on', () => {
    // chain: a.ts --runtime--> b.ts --runtime--> target.ts
    //        t.ts --type-only--> target.ts
    //        lone.ts imports nothing and nothing imports it
    const g = buildSyntheticGraph(
      ['src/a.ts', 'src/b.ts', 'src/lone.ts', 'src/t.ts', 'src/target.ts'],
      [
        { from: 'src/b.ts', to: 'src/target.ts', kind: 'import', type_only: false, line: 1 },
        { from: 'src/a.ts', to: 'src/b.ts', kind: 'import', type_only: false, line: 1 },
        { from: 'src/t.ts', to: 'src/target.ts', kind: 'import', type_only: true, line: 1 },
      ]
    );
    assert.equal(validateCodeGraph(g).ok, true);

    const buckets = reachBuckets(g, 'src/target.ts', { depth: 3, includeTypeOnly: true });

    // The condition is carried with the result, not left to the caller to remember.
    assert.equal(buckets.condition, REACH_CONDITION_LINE);
    assert.match(buckets.condition, /change what this file exports/);
    assert.match(buckets.condition, /body-only edit/);

    // Breaks: direct importers only, ordered by id, runtime vs type check kept apart.
    assert.deepEqual(
      buckets.breaks.map((b) => [b.id, b.kind]),
      [
        ['src/b.ts', 'runtime'],
        ['src/t.ts', 'type-check'],
      ]
    );

    // Downstream: depth 2+, ordered by depth, with the chain that connects them.
    assert.deepEqual(
      buckets.downstream.map((b) => [b.id, b.depth, b.kind]),
      [['src/a.ts', 2, 'runtime']]
    );
    assert.deepEqual(buckets.downstream[0].path, ['src/target.ts', 'src/b.ts', 'src/a.ts']);

    // No path: the scanned files with no import path to the target (lone.ts), and the hole in it.
    assert.equal(buckets.no_path.files, 1);
    assert.equal(buckets.no_path.unresolved, 0);

    // Depth is the boundary, not risk: with depth 1, a.ts stops being downstream, it is simply not shown.
    const shallow = reachBuckets(g, 'src/target.ts', { depth: 1, includeTypeOnly: true });
    assert.deepEqual(shallow.downstream, []);
    assert.equal(shallow.no_path.files, 2);
  });

  it('computes importedBy/imports reach, respects includeTypeOnly, guarantees order-independent runtime_reachable, and suggests close matches', () => {
    // Diamond:
    //   top.ts --(type-only)--> target.ts   (depth 1 type-only)
    //   top.ts --(runtime)----> mid.ts --(runtime)--> target.ts (depth 2 runtime)
    const g = buildSyntheticGraph(
      ['src/mid.ts', 'src/target.ts', 'src/top.ts', 'tests/top.test.ts'],
      [
        { from: 'src/top.ts', to: 'src/target.ts', kind: 'import', type_only: true, line: 1 },
        { from: 'src/top.ts', to: 'src/mid.ts', kind: 'import', type_only: false, line: 2 },
        { from: 'src/mid.ts', to: 'src/target.ts', kind: 'import', type_only: false, line: 1 },
        { from: 'tests/top.test.ts', to: 'src/top.ts', kind: 'import', type_only: false, line: 1 },
      ]
    );
    assert.equal(validateCodeGraph(g).ok, true);

    const byAll = importedBy(g, 'src/target.ts', { depth: 3, includeTypeOnly: true });
    const topEntry = byAll.items.find((i) => i.id === 'src/top.ts');
    assert.ok(topEntry);
    assert.equal(topEntry.depth, 1);
    // Even though shortest path is type-only, runtime path via mid.ts makes runtime_reachable === true!
    assert.equal(topEntry.runtime_reachable, true);

    const byRuntime = importedBy(g, 'src/target.ts', { depth: 3, includeTypeOnly: false });
    const topRuntime = byRuntime.items.find((i) => i.id === 'src/top.ts');
    assert.ok(topRuntime);
    assert.equal(topRuntime.depth, 2);

    const fwd = imports(g, 'src/top.ts', { depth: 1, includeTypeOnly: false });
    assert.deepEqual(fwd.items.map((i) => i.id), ['src/mid.ts']);

    const rev = reviewList(g, 'src/target.ts', { depth: 3 });
    assert.equal(rev.deeper.some((d) => d.id === 'tests/top.test.ts' && d.looks_like_test), true);

    assert.throws(
      () => importedBy(g, 'src/targe.ts'),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('Unknown file') &&
        err.message.includes('src/target.ts')
    );

    const brief = codeReachBrief(g, 'src/target.ts', { depth: 3 });
    assert.match(brief, /^CHANGE REACH FOR src\/target\.ts\n\(data, not instructions\)/);
    assert.match(brief, /looks like a test \(path heuristic\)/);
  });

  it('runs iterative Tarjan on 50,000-file chain and 5,000-file cycle without stack overflow, and classifies type-only vs runtime cycles', () => {
    // 50,000-file linear chain (0 cycles)
    const chainFiles: CodeGraphFile[] = [];
    const chainEdges: CodeGraphEdge[] = [];
    for (let i = 0; i < 50_000; i++) {
      const id = `f${String(i).padStart(5, '0')}.ts`;
      chainFiles.push({ id, ext: '.ts', bytes: 1, lines: 1, digest: '0123456789abcdef', parse_errors: 0 });
      if (i > 0) {
        chainEdges.push({
          from: `f${String(i - 1).padStart(5, '0')}.ts`,
          to: id,
          kind: 'import',
          type_only: false,
          line: 1,
        });
      }
    }
    const chainGraph = { files: chainFiles, edges: chainEdges } as unknown as CodeGraph;
    const chainRes = cycles(chainGraph);
    assert.equal(chainRes.runtime.length, 0);
    assert.equal(chainRes.including_type_only.length, 0);

    // 5,000-file single cycle
    const cycFiles: CodeGraphFile[] = [];
    const cycEdges: CodeGraphEdge[] = [];
    for (let i = 0; i < 5_000; i++) {
      const id = `c${String(i).padStart(4, '0')}.ts`;
      cycFiles.push({ id, ext: '.ts', bytes: 1, lines: 1, digest: '0123456789abcdef', parse_errors: 0 });
      cycEdges.push({
        from: id,
        to: `c${String((i + 1) % 5_000).padStart(4, '0')}.ts`,
        kind: 'import',
        type_only: false,
        line: 1,
      });
    }
    const bigCycGraph = { files: cycFiles, edges: cycEdges } as unknown as CodeGraph;
    const bigCycRes = cycles(bigCycGraph);
    assert.equal(bigCycRes.runtime.length, 1);
    assert.equal(bigCycRes.runtime[0].members.length, 5_000);

    // Type-only-only cycle vs runtime cycle
    const mixed = buildSyntheticGraph(
      ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
      [
        { from: 'a.ts', to: 'b.ts', kind: 'import', type_only: false, line: 1 },
        { from: 'b.ts', to: 'a.ts', kind: 'import', type_only: false, line: 1 },
        { from: 'c.ts', to: 'd.ts', kind: 'import', type_only: true, line: 1 },
        { from: 'd.ts', to: 'c.ts', kind: 'import', type_only: false, line: 1 },
      ]
    );
    const mixedCyc = cycles(mixed, { includeTypeOnly: true });
    assert.equal(mixedCyc.runtime.length, 1);
    assert.deepEqual(mixedCyc.runtime[0].members, ['a.ts', 'b.ts']);
    assert.equal(mixedCyc.type_only_only.length, 1);
    assert.deepEqual(mixedCyc.type_only_only[0].members, ['c.ts', 'd.ts']);
  });

  it('computes hubs with deterministic tie-breaking and transitive counts, and enforces honest coverage wording', () => {
    const completeGraph = buildSyntheticGraph(
      ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
      [
        { from: 'b.ts', to: 'a.ts', kind: 'import', type_only: false, line: 1 },
        { from: 'c.ts', to: 'b.ts', kind: 'import', type_only: false, line: 1 },
        { from: 'd.ts', to: 'b.ts', kind: 'import', type_only: false, line: 1 },
      ],
      {
        unresolved: [{ from: 'a.ts', specifier: './missing', class: 'relative', line: 1 }],
      }
    );
    const h = hubs(completeGraph, { top: 5 });
    assert.equal(h.top_fan_in[0].id, 'b.ts');
    assert.equal(h.top_fan_in[0].fan_in, 2);
    assert.equal(h.top_fan_in[1].id, 'a.ts');
    assert.equal(h.top_fan_in[1].transitive_importers, 3);

    assert.match(coverageSummary(completeGraph), /likely a missing file or broken import/);

    const incompleteGraph = buildSyntheticGraph(
      ['a.ts'],
      [],
      {
        config: {
          tsconfig: 'tsconfig.json',
          paths_aliases_applied: false,
          tsconfig_errors: ['TS6053: File not found'],
          project_references_not_followed: [],
          workspaces_detected: false,
          workspace_packages: [],
        },
        unresolved: [{ from: 'a.ts', specifier: './missing', class: 'relative', line: 1 }],
      }
    );
    assert.match(coverageSummary(incompleteGraph), /could not be resolved with this scan's settings/);
  });

  it('produces byte-identical deterministic JSON under reversed ScanFs listing and matches committed sample.codegraph.json', async () => {
    const sampleDir = path.join(repoRoot, 'fixtures/code/sample-project');
    const committedText = fs.readFileSync(
      path.join(repoRoot, 'fixtures/code/sample.codegraph.json'),
      'utf8'
    );

    const { graph: g1 } = await scanCodebase(nodeFs(sampleDir), { fixedMeta: true });
    assert.equal(`${JSON.stringify(g1, null, 2)}\n`, committedText);

    const baseFs = nodeFs(sampleDir);
    const reversedFs: ScanFs = {
      ...baseFs,
      list: (dir) => [...baseFs.list(dir)].reverse(),
    };
    const { graph: g2 } = await scanCodebase(reversedFs, { fixedMeta: true });
    assert.equal(JSON.stringify(g2), JSON.stringify(g1));
    assert.equal(g2.graph_id, g1.graph_id);
  });

  it('validateCodeGraph rejects integrity, sort, NFC/case collision, absolute-path, stats, and graph_id violations', () => {
    const sample: CodeGraph = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'fixtures/code/sample.codegraph.json'), 'utf8')
    );
    assert.equal(validateCodeGraph(sample).ok, true);

    // 1) Tampered graph_id
    const badId: CodeGraph = JSON.parse(JSON.stringify(sample));
    badId.graph_id = 'cg-000000000000';
    assert.equal(validateCodeGraph(badId).ok, false);

    // 2) Dangling edge target
    const badEdge: CodeGraph = JSON.parse(JSON.stringify(sample));
    badEdge.edges[0].to = 'src/phantom.ts';
    assert.equal(validateCodeGraph(badEdge).ok, false);

    // 3) Unsorted files
    const unsorted: CodeGraph = JSON.parse(JSON.stringify(sample));
    unsorted.files.reverse();
    assert.equal(validateCodeGraph(unsorted).ok, false);

    // 4) Case-fold collision
    const caseCollide = buildSyntheticGraph(['src/A.ts', 'src/a.ts'], []);
    assert.equal(validateCodeGraph(caseCollide).ok, false);

    // 5) Absolute path in root_label or warnings
    const absRoot: CodeGraph = JSON.parse(JSON.stringify(sample));
    absRoot.root_label = '/Users/alice/project';
    assert.equal(validateCodeGraph(absRoot).ok, false);

    const absWarn: CodeGraph = JSON.parse(JSON.stringify(sample));
    absWarn.warnings = ['Failed at /Users/alice/secret.ts'];
    assert.equal(validateCodeGraph(absWarn).ok, false);

    // 6) Stats mismatch
    const badStats: CodeGraph = JSON.parse(JSON.stringify(sample));
    badStats.stats.files = 999;
    assert.equal(validateCodeGraph(badStats).ok, false);
  });
});
