import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanCodebase } from '../src/code/scan.js';
import { nodeFs } from '../src/code/fs.js';

/**
 * Two defects found while measuring the answer key, written down as tests.
 *
 * Both are answer-changing: each one turns a real blast radius into a shorter
 * one without saying so, and a shorter answer that looks confident is the
 * failure mode the answer key exists to catch. Both are skipped rather than
 * deleted, so the defect is visible in the suite until it is fixed.
 *
 * The measurements behind them are in docs/14-answer-key.md.
 */

function writeProject(root: string): void {
  fs.mkdirSync(path.join(root, 'src', 'lib'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify(
      { compilerOptions: { baseUrl: '.', paths: { 'src/*': ['./src/*'] }, moduleResolution: 'node' } },
      null,
      2
    )
  );
  fs.writeFileSync(path.join(root, 'src', 'lib', 'misc.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(root, 'src', 'app.ts'), "import { a } from 'src/lib/misc';\nexport const b = a;\n");
}

describe('answer-changing defects from the answer key', () => {
  it('keeps path aliases when the scan root is a subdirectory of the project', { skip: 'known defect: scanning server/src instead of server loses the tsconfig at server/ and the scan falls back to no aliases. Measured on immich: 1 edge out of 622 files instead of 4072. See docs/14-answer-key.md.' }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-alias-'));
    try {
      writeProject(root);
      const { graph } = await scanCodebase(nodeFs(path.join(root, 'src')), { rootLabel: 'subdir' });
      assert.equal(graph.edges.length, 1, 'the src/* import should resolve from a scan rooted at src/');
      assert.equal(graph.config.paths_aliases_applied, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('says when the file cap truncated a scan, in the reach answer as well as the scan output', { skip: 'known defect: the scan output reports the cap, but the reach brief a user reads does not carry it next to the answer. See docs/14-answer-key.md.' }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-cap-'));
    try {
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      for (let i = 0; i < 6; i += 1) fs.writeFileSync(path.join(root, 'src', `f${i}.ts`), `export const v${i} = ${i};\n`);
      const { graph } = await scanCodebase(nodeFs(root), { rootLabel: 'cap', limits: { max_files: 3 } });
      const warnings = [...graph.warnings, ...graph.config.tsconfig_errors];
      assert.ok(
        warnings.some((w) => /max_files|truncat|stopped early/i.test(w)),
        `a truncated scan must say so in its warnings, got: ${JSON.stringify(warnings)}`
      );
      assert.equal(graph.stats.truncated, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
