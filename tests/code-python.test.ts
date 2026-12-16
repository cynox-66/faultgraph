import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pyImporters, pyModuleOf, scanPython } from '../src/code/python.js';

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-py-'));
  for (const [name, body] of Object.entries(files)) {
    const abs = path.join(root, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  return root;
}

describe('the Python import edge', () => {
  it('resolves an absolute import, a relative import and a parent-package import to one module', () => {
    const root = fixture({
      'src/pkg/__init__.py': '',
      'src/pkg/helpers.py': 'def f():\n    return 1\n',
      'src/pkg/app.py': 'from pkg.helpers import f\n',
      'src/pkg/blueprints.py': 'from .helpers import f\n',
      'src/pkg/sansio/scaffold.py': 'from ..helpers import f\n',
    });
    const scan = scanPython(root);
    const importers = pyImporters(scan, 'pkg.helpers');
    assert.deepEqual(
      importers.files.map((f) => f.file),
      ['src/pkg/app.py', 'src/pkg/blueprints.py', 'src/pkg/sansio/scaffold.py'],
    );
    assert.equal(importers.nameStillProvided, true);
  });

  it('reads a comma-separated import and drops the alias, so the module is still named', () => {
    const root = fixture({
      'pkg/helpers.py': '',
      'pkg/app.py': 'import os, pkg.helpers as h\n',
    });
    const importers = pyImporters(scanPython(root), 'pkg.helpers');
    assert.deepEqual(importers.files.map((f) => f.file), ['pkg/app.py']);
  });

  it('does not claim a file that imports the package rather than the module', () => {
    const root = fixture({
      'pkg/helpers.py': '',
      'pkg/app.py': 'import pkg\nfrom pkg import other\n',
    });
    const importers = pyImporters(scanPython(root), 'pkg.helpers');
    assert.deepEqual(importers.files, []);
    assert.equal(importers.nameStillProvided, true);
  });

  it('names the module a moved file provides, dropping a src layout root', () => {
    const root = fixture({ 'src/poetry/utils/helpers.py': '' });
    assert.equal(pyModuleOf(root, 'src/poetry/utils/helpers.py'), 'poetry.utils.helpers');
    assert.equal(pyModuleOf(root, 'src/poetry/utils/__init__.py'), 'poetry.utils');
  });

  it('reports the name as no longer provided once the moved file is the only one that had it', () => {
    const root = fixture({
      'pkg/helpers.py': '',
      'pkg/app.py': 'from pkg.helpers import f\n',
    });
    const scan = scanPython(root);
    const importers = pyImporters(scan, 'pkg.gone');
    assert.equal(importers.nameStillProvided, false);
  });

  it('does not see a module imported from a string, and says so in its limits', () => {
    const root = fixture({
      'pkg/helpers.py': '',
      'pkg/app.py': 'import importlib\nmod = importlib.import_module("pkg.helpers")\n',
    });
    const scan = scanPython(root);
    assert.deepEqual(pyImporters(scan, 'pkg.helpers').files, []);
    assert.ok(scan.limits.some((l) => /string at runtime/.test(l)));
  });
});
