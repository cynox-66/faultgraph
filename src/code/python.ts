import fs from 'node:fs';
import path from 'node:path';

/**
 * The import edge in Python.
 *
 * Python has no resolver to borrow the way TypeScript does: `import a.b` is
 * answered by the interpreter's own search path at runtime. So the edge is read
 * from the source: every `import` and `from ... import` statement is taken as
 * written, and a module name is resolved against the files in the tree, which is
 * what the interpreter would find for the same layout.
 *
 * What this deliberately does not do: it does not evaluate `__all__`, `importlib`
 * or a specifier built from a string, and it does not follow a package installed
 * as a distribution. Both are recorded as limits rather than guessed at.
 */

export interface PyImport {
  /** The module as written, e.g. `flask.helpers` or `.helpers`. */
  raw: string;
  /** The module name it resolves to, e.g. `flask.helpers`. */
  module: string;
  /** 1-based line. */
  line: number;
  form: 'import' | 'from';
  relative: boolean;
}

export interface PyFile {
  /** Repository-relative path, forward slashes. */
  file: string;
  /** The module name this file provides, when it provides one. */
  module: string | null;
  imports: PyImport[];
}

export interface PyScan {
  files: PyFile[];
  /** Module name -> files that provide it. */
  modules: Map<string, string[]>;
  limits: string[];
}

const SOURCE_ROOTS = new Set(['src', 'lib', 'python']);

function moduleNameFor(relPath: string): string | null {
  if (!relPath.endsWith('.py')) return null;
  const parts = relPath.slice(0, -3).split('/');
  if (parts[0] !== undefined && SOURCE_ROOTS.has(parts[0])) parts.shift();
  if (parts[parts.length - 1] === '__init__') parts.pop();
  if (parts.length === 0) return null;
  return parts.join('.');
}

/** Import statements in one file, as written. */
export function readPyImports(
  text: string
): { raw: string; line: number; form: 'import' | 'from'; relative: boolean }[] {
  const out: { raw: string; line: number; form: 'import' | 'from'; relative: boolean }[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').replace(/#.*$/, '').trim();
    const from = /^from\s+(\.*[\w.]*)\s+import\b/.exec(line);
    if (from !== null) {
      const raw = from[1] ?? '';
      out.push({ raw, line: i + 1, form: 'from', relative: raw.startsWith('.') });
      continue;
    }
    const imp = /^import\s+(.+)$/.exec(line);
    if (imp !== null) {
      for (const part of (imp[1] ?? '').split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0]?.trim() ?? '';
        if (name === '') continue;
        out.push({ raw: name, line: i + 1, form: 'import', relative: name.startsWith('.') });
      }
    }
  }
  return out;
}

/** Resolve a relative specifier against the file that wrote it. */
function resolveRelative(importerModule: string | null, raw: string): string | null {
  if (importerModule === null) return null;
  const dots = /^\.+/.exec(raw)?.[0].length ?? 0;
  const rest = raw.slice(dots);
  const base = importerModule.split('.');
  base.pop();
  for (let i = 1; i < dots; i += 1) base.pop();
  const parts = [...base, ...(rest === '' ? [] : rest.split('.'))].filter((p) => p !== '');
  return parts.length === 0 ? null : parts.join('.');
}

export function scanPython(root: string): PyScan {
  const realRoot = path.resolve(root);
  const files: PyFile[] = [];
  const modules = new Map<string, string[]>();
  const stack = [realRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (['.git', '__pycache__', 'node_modules', 'build', 'dist', '.venv', 'venv'].includes(entry.name)) continue;
        stack.push(abs);
        continue;
      }
      if (!entry.name.endsWith('.py')) continue;
      const rel = path.relative(realRoot, abs).split(path.sep).join('/');
      const module = moduleNameFor(rel);
      if (module !== null) {
        const list = modules.get(module) ?? [];
        list.push(rel);
        modules.set(module, list);
      }
      files.push({ file: rel, module, imports: [] });
    }
  }
  for (const entry of files) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(realRoot, entry.file), 'utf8');
    } catch {
      continue;
    }
    for (const raw of readPyImports(text)) {
      const module = raw.relative ? resolveRelative(entry.module, raw.raw) : raw.raw;
      if (module === null) continue;
      entry.imports.push({ ...raw, module });
    }
  }
  files.sort((a, b) => a.file.localeCompare(b.file));
  return {
    files,
    modules,
    limits: [
      'An import built from a string at runtime (importlib, __import__, a variable) is not seen.',
      'A module a package installs rather than the tree provides is not resolved, so it is not claimed either way.',
      'The module name comes from the layout: a leading src/, lib/ or python/ directory is dropped, which is what the interpreter sees for a src layout.',
    ],
  };
}

export interface PyImporters {
  /** Files that import the module by that name. */
  files: { file: string; imports: { line: number; raw: string; form: string }[] }[];
  /** True when another file in the tree still provides that module name. */
  nameStillProvided: boolean;
}

/** Which files import `module` — the blast radius of that module moving away. */
export function pyImporters(scan: PyScan, module: string): PyImporters {
  const files: { file: string; imports: { line: number; raw: string; form: string }[] }[] = [];
  for (const entry of scan.files) {
    const hits = entry.imports.filter((i) => i.module === module);
    if (hits.length === 0) continue;
    files.push({ file: entry.file, imports: hits.map((h) => ({ line: h.line, raw: h.raw, form: h.form })) });
  }
  const providers = scan.modules.get(module) ?? [];
  return { files: files.sort((a, b) => a.file.localeCompare(b.file)), nameStillProvided: providers.length > 0 };
}

/** The module name a file provides, for a move. */
export function pyModuleOf(root: string, file: string): string | null {
  const realRoot = path.resolve(root);
  return moduleNameFor(path.relative(realRoot, path.resolve(realRoot, file)).split(path.sep).join('/'));
}
