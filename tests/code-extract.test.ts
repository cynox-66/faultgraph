import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodeFs, type ScanFs } from '../src/code/fs.js';
import { scanCodebase } from '../src/code/scan.js';
import { validateCodeGraph } from '../src/code/validate.js';

const tempDirs: string[] = [];

function makeTempProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faultline-code-extract-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('T20 Codebase extractor, resolver, config, limits, and cancellation', () => {
  it('extracts every supported import/export/require/dynamic/triple-slash form and distinguishes runtime vs type-only', async () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({
        name: 'extract-matrix',
        dependencies: { zod: '^3.0.0' },
        devDependencies: { vitest: '^2.0.0' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { '@lib/*': ['src/lib/*'] },
        },
      }),
      'src/lib/a.ts': 'export default 1; export type AType = string;\n',
      'src/lib/b.ts': 'export const b = 2;\n',
      'src/lib/c.ts': 'export const c = 3;\n',
      'src/lib/d.ts': 'export const d = 4;\n',
      'src/lib/e.ts': 'export const e = 5;\n',
      'src/lib/f.mts': 'export const f = 6;\n',
      'src/lib/g.cts': 'export const g = 7;\n',
      'src/lib/h.tsx': 'export const H = () => null;\n',
      'src/lib/j.jsx': 'export const J = () => null;\n',
      'src/lib/data.json': '{"ok": true}\n',
      'src/lib/side.ts': 'export const side = true;\n',
      'src/lib/types.ts': 'export interface T { x: number }\n',
      'src/lib/dyn.ts': 'export const dyn = 9;\n',
      'src/lib/req.ts': 'export const req = 10;\n',
      'src/lib/ieq.ts': 'export const ieq = 11;\n',
      'src/lib/ref.ts': 'export const ref = 12;\n',
      'src/index.ts': [
        '/// <reference path="./lib/ref.ts" />',
        '/// <reference types="vitest" />',
        'import defA, { type AType } from "@lib/a";',
        'import type { T } from "./lib/types.js";',
        'import { type T as T2 } from "./lib/types.js";',
        'import {} from "./lib/side.js";',
        'import "./lib/b.js";',
        'import * as nsC from "./lib/c.js";',
        'export { d } from "./lib/d.js";',
        'export * as nsE from "./lib/e.js";',
        'import { f } from "./lib/f.mjs";',
        'import { g } from "./lib/g.cjs";',
        'import { H } from "./lib/h";',
        'import { J } from "./lib/j";',
        'import data from "./lib/data.json";',
        'import ieq = require("./lib/ieq");',
        'const reqVal = require("./lib/req");',
        'import fs from "node:fs";',
        'import path from "path";',
        'import { z } from "zod";',
        'import mystery from "not-in-pkg";',
        'import missing from "./lib/does-not-exist.js";',
        'export type InlineRef = import("./lib/types.js").T;',
        'export async function load(name: string) {',
        '  const x = await import("./lib/dyn.js");',
        '  const y = await import(`./lib/dyn.js`);',
        '  const z2 = await import(`./lib/${name}.js`);',
        '  return [defA, nsC, f, g, H, J, data, ieq, reqVal, fs, path, z, mystery, missing, x, y, z2];',
        '}',
      ].join('\n'),
    });

    const { graph } = await scanCodebase(nodeFs(root), { rootLabel: 'extract-matrix' });
    const v = validateCodeGraph(graph);
    assert.equal(v.ok, true, v.ok ? '' : JSON.stringify(v.errors));

    const fromIndex = graph.edges.filter((e) => e.from === 'src/index.ts');
    const byTarget = (to: string) => fromIndex.filter((e) => e.to === to);

    // Mixed default + inline type-only named is runtime (type_only: false)
    assert.equal(byTarget('src/lib/a.ts').some((e) => e.kind === 'import' && !e.type_only), true);
    // `import {} from ...` is runtime (type_only: false)
    assert.equal(byTarget('src/lib/side.ts').some((e) => !e.type_only), true);
    // Side-effect import
    assert.equal(byTarget('src/lib/b.ts').some((e) => e.kind === 'side-effect-import' && !e.type_only), true);
    // Namespace import
    assert.equal(byTarget('src/lib/c.ts').some((e) => e.kind === 'import' && !e.type_only), true);
    // Re-exports
    assert.equal(byTarget('src/lib/d.ts').some((e) => e.kind === 'export-from' && !e.type_only), true);
    assert.equal(byTarget('src/lib/e.ts').some((e) => e.kind === 'export-from' && !e.type_only), true);
    // .mts, .cts, .tsx, .jsx
    assert.equal(byTarget('src/lib/f.mts').length >= 1, true);
    assert.equal(byTarget('src/lib/g.cts').length >= 1, true);
    assert.equal(byTarget('src/lib/h.tsx').length >= 1, true);
    assert.equal(byTarget('src/lib/j.jsx').length >= 1, true);
    // import = require and require()
    assert.equal(byTarget('src/lib/ieq.ts').some((e) => e.kind === 'import-equals' && !e.type_only), true);
    assert.equal(byTarget('src/lib/req.ts').some((e) => e.kind === 'require' && !e.type_only), true);
    // Triple-slash path
    assert.equal(byTarget('src/lib/ref.ts').some((e) => e.kind === 'triple-slash'), true);
    // Type-only imports + import("...").T
    assert.equal(byTarget('src/lib/types.ts').every((e) => e.type_only), true);
    assert.equal(byTarget('src/lib/types.ts').some((e) => e.kind === 'type-import-expr'), true);
    // Literal & no-substitution template dynamic import
    assert.equal(
      byTarget('src/lib/dyn.ts').filter((e) => e.kind === 'dynamic-import').length,
      2
    );
    // JSON import is NOT a graph edge; counted in stats.json_imports
    assert.equal(graph.edges.some((e) => e.to.endsWith('.json')), false);
    assert.equal(graph.stats.json_imports, 1);

    // External: node:fs, path as node-core; zod declared; vitest via triple-slash types
    assert.equal(graph.external.some((x) => x.package === 'node:fs' && x.declared === 'node-core'), true);
    assert.equal(graph.external.some((x) => x.package === 'node:path' && x.declared === 'node-core'), true);
    assert.equal(graph.external.some((x) => x.package === 'zod' && x.declared === 'dependency'), true);

    // Unresolved classes
    assert.equal(
      graph.unresolved.some((u) => u.class === 'computed-dynamic' && u.from === 'src/index.ts'),
      true
    );
    assert.equal(
      graph.unresolved.some((u) => u.class === 'relative' && u.specifier === './lib/does-not-exist.js'),
      true
    );
    assert.equal(
      graph.unresolved.some((u) => u.class === 'bare-declared' && u.specifier === 'zod'),
      true
    );
    assert.equal(
      graph.unresolved.some((u) => u.class === 'bare-undeclared' && u.specifier === 'not-in-pkg'),
      true
    );
    assert.equal(graph.config.paths_aliases_applied, true);
  });

  it('handles JSONC tsconfig, relative extends, missing extends TS6053 with paths still applied, project references, and no tsconfig', async () => {
    // 1) Relative extends + JSONC comments/trailing commas + project references
    const relExtRoot = makeTempProject({
      'tsconfig.base.json': `{
        // comment in base config
        "compilerOptions": {
          "baseUrl": ".",
          "paths": { "@shared/*": ["src/shared/*"], },
        },
      }`,
      'tsconfig.json': `{
        /* extends relative */
        "extends": "./tsconfig.base.json",
        "references": [{ "path": "./packages/sub" },],
      }`,
      'src/shared/util.ts': 'export const u = 1;\n',
      'src/main.ts': 'import { u } from "@shared/util"; console.log(u);\n',
    });
    const { graph: g1 } = await scanCodebase(nodeFs(relExtRoot), { rootLabel: 'rel-ext' });
    assert.equal(validateCodeGraph(g1).ok, true);
    assert.equal(g1.edges.some((e) => e.from === 'src/main.ts' && e.to === 'src/shared/util.ts'), true);
    assert.deepEqual(g1.config.project_references_not_followed, ['packages/sub']);

    // 2) Missing npm extends package (TS6053) still applies explicit paths & records warning
    const missingExtRoot = makeTempProject({
      'tsconfig.json': JSON.stringify({
        extends: '@missing-org/tsconfig/base.json',
        compilerOptions: {
          baseUrl: '.',
          paths: { '@app/*': ['src/app/*'] },
        },
      }),
      'src/app/helper.ts': 'export const h = 1;\n',
      'src/entry.ts': 'import { h } from "@app/helper"; export const v = h;\n',
    });
    const { graph: g2 } = await scanCodebase(nodeFs(missingExtRoot), { rootLabel: 'missing-ext' });
    assert.equal(validateCodeGraph(g2).ok, true);
    assert.equal(g2.config.tsconfig_errors.length > 0, true);
    assert.equal(g2.config.paths_aliases_applied, true);
    assert.equal(g2.edges.some((e) => e.from === 'src/entry.ts' && e.to === 'src/app/helper.ts'), true);
    assert.equal(g2.warnings.some((w) => w.includes('extended config')), true);

    // 3) No tsconfig at all defaults to ESNext/Bundler
    const noTsRoot = makeTempProject({
      'a.ts': 'export const a = 1;\n',
      'b.ts': 'import { a } from "./a"; export const b = a;\n',
    });
    const { graph: g3 } = await scanCodebase(nodeFs(noTsRoot), { rootLabel: 'no-ts' });
    assert.equal(validateCodeGraph(g3).ok, true);
    assert.equal(g3.config.tsconfig, null);
    assert.equal(g3.edges.length, 1);
  });

  it('classifies workspace packages, skips symlinks, counts .vue unsupported, handles syntax errors and over-size files', async () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({
        name: 'mono',
        workspaces: ['packages/*'],
      }),
      'packages/ui/package.json': JSON.stringify({ name: '@mono/ui' }),
      'packages/ui/index.ts': 'export const ui = 1;\n',
      'src/app.ts': 'import { ui } from "@mono/ui"; export const x = ui;\n',
      'src/broken.ts': 'import {\nimport { ui } from "./app";\nconst a = ;;;\n',
      'src/App.vue': '<template><div>hi</div></template>\n',
      'src/huge.ts': 'export const s = "' + 'a'.repeat(2048) + '";\n',
    });

    // Create a symlinked directory inside root pointing to another temp dir
    const outsideTarget = makeTempProject({ 'secret.ts': 'export const s = 1;\n' });
    fs.symlinkSync(outsideTarget, path.join(root, 'src/linked-dir'));

    const { graph } = await scanCodebase(nodeFs(root), {
      rootLabel: 'mono',
      limits: { max_file_bytes: 1024 },
    });
    assert.equal(validateCodeGraph(graph).ok, true);
    assert.equal(graph.config.workspaces_detected, true);
    assert.equal(graph.config.workspace_packages.includes('@mono/ui'), true);
    // A workspace package with an index.ts entry now resolves; it is a graph
    // edge, not an unresolved import.
    assert.equal(
      graph.edges.some((e) => e.from === 'src/app.ts' && e.to === 'packages/ui/index.ts'),
      true
    );
    assert.equal(
      graph.unresolved.some((u) => u.class === 'workspace-package' && u.specifier === '@mono/ui'),
      false
    );
    assert.equal(graph.skipped.symlinks, 1);
    assert.equal(graph.skipped.over_file_cap, 1);
    assert.equal(graph.files.some((f) => f.id === 'src/huge.ts'), false);
    assert.equal(graph.skipped.unsupported.some((u) => u.ext === '.vue' && u.count === 1), true);
    const brokenFile = graph.files.find((f) => f.id === 'src/broken.ts');
    assert.ok(brokenFile);
    assert.ok(brokenFile.parse_errors > 0);
    assert.equal(graph.stats.parse_error_files, 1);
    // Broken empty import specifier must NOT produce an empty-specifier edge
    assert.equal(graph.edges.some((e) => e.from === 'src/broken.ts' && e.to === ''), false);
  });

  it('resolves workspace imports through pnpm-workspace.yaml, the exports map, entry points and .js-to-.ts', async () => {
    const root = makeTempProject({
      // No `workspaces` field at all: pnpm-only monorepos declare the list in the yaml.
      'package.json': JSON.stringify({ name: 'mono-pnpm', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - 'apps/*'\n  - '!**/test/**'\n",
      'packages/ui/package.json': JSON.stringify({
        name: '@mono/ui',
        exports: {
          '.': { types: './src/index.ts', import: './src/index.ts' },
          './button': { import: './src/button.ts', types: './src/button.ts' },
          './widgets/*': './src/widgets/*.ts',
          './dist-only': './dist/missing.js',
        },
      }),
      'packages/ui/src/index.ts': 'export const ui = 1;\n',
      'packages/ui/src/button.ts': 'export const button = 1;\n',
      'packages/ui/src/widgets/card.ts': 'export const card = 1;\n',
      // Entry-point fallback: `main` names a source file, no exports map.
      'apps/web/package.json': JSON.stringify({ name: '@mono/web', main: './src/index.ts' }),
      'apps/web/src/index.ts': 'export const web = 1;\n',
      // Subpath through the package directory, plus the NodeNext `.js` -> `.ts` form.
      'packages/lib/package.json': JSON.stringify({ name: '@mono/lib', main: './index.ts' }),
      'packages/lib/index.ts': 'export const lib = 1;\n',
      'packages/lib/server-only/db.ts': 'export const db = 1;\n',
      'src/app.ts': [
        'import { ui } from "@mono/ui";',
        'import { button } from "@mono/ui/button";',
        'import { card } from "@mono/ui/widgets/card";',
        'import { missing } from "@mono/ui/dist-only";',
        'import { web } from "@mono/web";',
        'import { lib } from "@mono/lib";',
        'import { db } from "@mono/lib/server-only/db.js";',
      ].join('\n') + '\n',
    });

    const { graph } = await scanCodebase(nodeFs(root), { rootLabel: 'mono-pnpm' });
    assert.equal(validateCodeGraph(graph).ok, true);
    assert.equal(graph.config.workspaces_detected, true);
    assert.equal(graph.config.workspace_packages.includes('@mono/ui'), true);
    assert.equal(graph.config.workspace_packages.includes('@mono/web'), true);
    assert.equal(graph.warnings.some((w) => w.includes('pnpm-workspace.yaml')), true);

    const targets = graph.edges.filter((e) => e.from === 'src/app.ts').map((e) => e.to).sort();
    assert.deepEqual(targets, [
      'apps/web/src/index.ts',
      'packages/lib/index.ts',
      'packages/lib/server-only/db.ts',
      'packages/ui/src/button.ts',
      'packages/ui/src/index.ts',
      'packages/ui/src/widgets/card.ts',
    ]);
    // An exports target that names build output the checkout does not contain stays
    // unresolved: there is no file to point at, and guessing one would be a false edge.
    assert.equal(
      graph.unresolved.some(
        (u) => u.class === 'workspace-package' && u.specifier === '@mono/ui/dist-only'
      ),
      true
    );
  });

  it('resolves a package\'s own `paths`/`baseUrl` tsconfig for files inside that package', async () => {
    const root = makeTempProject({
      'package.json': JSON.stringify({ name: 'mono-nested-config', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      // The scan root has no tsconfig; the package does, and its `src/*` alias is
      // how every import inside it is written.
      'packages/api/package.json': JSON.stringify({ name: '@mono/api', main: './src/index.ts' }),
      'packages/api/tsconfig.json': JSON.stringify({
        compilerOptions: { paths: { 'src/*': ['./src/*'] } },
        include: ['src'],
      }),
      'packages/api/src/index.ts': 'export const api = 1;\n',
      'packages/api/src/util.ts': 'export const util = 1;\n',
      'packages/api/src/route.ts': 'import { util } from "src/util.js"; export const route = util;\n',
      'packages/api/src/index2.ts': 'import { api } from "@mono/api"; export const x = api;\n',
    });

    const { graph } = await scanCodebase(nodeFs(root), { rootLabel: 'mono-nested-config' });
    assert.equal(validateCodeGraph(graph).ok, true);
    assert.equal(
      graph.edges.some((e) => e.from === 'packages/api/src/route.ts' && e.to === 'packages/api/src/util.ts'),
      true
    );
    assert.equal(
      graph.edges.some((e) => e.from === 'packages/api/src/index2.ts' && e.to === 'packages/api/src/index.ts'),
      true
    );
    assert.equal(graph.warnings.some((w) => w.includes('packages/api/tsconfig.json')), true);
  });

  it('says so when a scan resolves no import edge at all instead of looking healthy', async () => {
    const root = makeTempProject({
      'src/a.ts': 'import { z } from "zod";\nexport const a = z;\n',
      'src/b.ts': 'import { y } from "left-pad";\nexport const b = y;\n',
    });
    const { graph } = await scanCodebase(nodeFs(root), { rootLabel: 'empty-graph' });
    assert.equal(validateCodeGraph(graph).ok, true);
    assert.equal(graph.stats.edges, 0);
    assert.equal(graph.warnings.some((w) => w.includes('This graph is empty')), true);
  });

  it('enforces hard caps (truncated: true), cooperative deadline & AbortSignal in discovery and file loop, and loadability trimming', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 15; i++) {
      files[`src/f${String(i).padStart(2, '0')}.ts`] =
        i > 0 ? `import { v } from "./f${String(i - 1).padStart(2, '0')}"; export const v2 = v + ${i};\n` : 'export const v = 1;\n';
    }
    const root = makeTempProject(files);

    // 1) max_files hard cap
    const { graph: capped } = await scanCodebase(nodeFs(root), {
      rootLabel: 'capped',
      limits: { max_files: 5 },
    });
    assert.equal(capped.stats.truncated, true);
    assert.equal(capped.stats.files, 5);
    assert.equal(validateCodeGraph(capped).ok, true);

    // 2) Deadline during discovery using injected clock
    let tick = 0;
    const baseFs = nodeFs(root);
    const slowWalkFs: ScanFs = {
      ...baseFs,
      list: (dir) => {
        tick += 500;
        return baseFs.list(dir);
      },
    };
    const { graph: deadlineWalk } = await scanCodebase(slowWalkFs, {
      rootLabel: 'deadline-walk',
      limits: { scan_deadline_ms: 400 },
      now: () => tick,
    });
    assert.equal(deadlineWalk.stats.truncated, true);
    assert.equal(validateCodeGraph(deadlineWalk).ok, true);

    // 3) AbortSignal during file loop
    const ac = new AbortController();
    let reads = 0;
    const abortFileFs: ScanFs = {
      ...baseFs,
      readBytes: (p, max) => {
        reads += 1;
        if (reads >= 3) ac.abort();
        return baseFs.readBytes(p, max);
      },
    };
    const { graph: aborted } = await scanCodebase(abortFileFs, {
      rootLabel: 'aborted-files',
      signal: ac.signal,
    });
    assert.equal(aborted.stats.truncated, true);
    assert.equal(aborted.stats.files < 15, true);
    assert.equal(validateCodeGraph(aborted).ok, true);

    // 4) Loadability trimming under tight max_serialized_bytes still yields valid graph < cap
    const { graph: trimmed } = await scanCodebase(nodeFs(root), {
      rootLabel: 'trimmed',
      limits: { max_serialized_bytes: 2600 },
    });
    const serializedBytes = Buffer.byteLength(JSON.stringify(trimmed), 'utf8');
    assert.equal(trimmed.stats.truncated, true);
    assert.ok(serializedBytes <= 2600, `Expected <= 2600 bytes, got ${serializedBytes}`);
    assert.equal(validateCodeGraph(trimmed).ok, true);
  });
});
