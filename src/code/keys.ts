import fs from 'node:fs';
import path from 'node:path';

/**
 * Keys, not files: the two edge types that are not imports.
 *
 * An environment edge is a key and the files that read it. A config edge is a
 * specifier a package manifest publishes and the files that import it. Neither
 * one is visible to an import graph, which is why a change that drops a key or
 * a published subpath reads as "nothing breaks" today.
 *
 * This module only reads text. It does not type-check and it does not resolve
 * modules, so it is honest about what it cannot see: a computed key
 * (`process.env[name]`), a key read through a re-export it cannot follow, and a
 * specifier built from a string. Those are reported as `dynamic` and belong in
 * Check these, never in Not affected.
 */

export type EnvReadForm =
  | 'process.env'
  | 'process.env.index'
  | 'import.meta.env'
  | 'typed-env'
  | 'process.env.destructured'
  | 'typed-env.destructured'
  | 'process.env.computed';

export interface EnvRead {
  /** Repository-relative path, forward slashes. */
  file: string;
  key: string;
  line: number;
  form: EnvReadForm;
}

export interface DeclaredKey {
  key: string;
  /** Where the declaration lives, repository-relative. */
  source: string;
  kind: 'dotenv' | 'schema';
}

export interface ConfigEdge {
  /** Repository-relative path of the importing file. */
  file: string;
  /** The exact specifier the file imports. */
  specifier: string;
  /** The package.json that publishes it, repository-relative. */
  package_json: string;
  /** The subpath key in the exports map, e.g. "./styles". */
  subpath: string;
}

export interface DotenvFile {
  /** Repository-relative path. */
  path: string;
  /**
   * True when the file is part of the deployed environment (`.env`, `.env.local`,
   * `.env.production`), false when it is documentation (`.env.example` and
   * friends). A key in a documentation file is documented, not set.
   */
  shipped: boolean;
}

export interface KeyScan {
  env_files: DotenvFile[];
  declared: DeclaredKey[];
  reads: EnvRead[];
  config: ConfigEdge[];
  /** Files the scan could not read as text. */
  skipped: string[];
  /** Things this scan cannot see, said out loud. */
  limits: string[];
}

const SOURCE_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'coverage', '.git', 'out', 'vendor']);
const ENV_NAME = /^\.env(\..+)?$/;
const ENV_EXAMPLE = /\.env\.(example|sample|template|dist)$/;
const KEY_RE = /^[A-Z][A-Z0-9_]*$/;

const DOTENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const SCHEMA_KEY = /^\s*([A-Z][A-Z0-9_]*)\s*:\s*(?:z\.|Z[A-Za-z])/;

const DESTRUCTURE = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(process\.env|env)\b/g;
const COMPUTED = /\bprocess\.env\[\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\]/g;

const READ_PATTERNS: { form: EnvReadForm; re: RegExp }[] = [
  { form: 'process.env', re: /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g },
  { form: 'process.env.index', re: /\bprocess\.env\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g },
  { form: 'import.meta.env', re: /\bimport\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g },
  // A typed env object (t3-env, convict, a local schema module) is read as
  // `env.KEY`. Only names that look like keys are taken, so `env.path` in an
  // unrelated module does not become a false edge.
  { form: 'typed-env', re: /\benv\.([A-Z][A-Z0-9_]{2,})\b/g },
];

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function walkFiles(root: string, out: { files: string[]; envFiles: string[]; manifests: string[]; skipped: string[] }): void {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      out.skipped.push(toPosix(path.relative(root, dir)));
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(abs);
        continue;
      }
      if (ENV_NAME.test(entry.name)) out.envFiles.push(abs);
      else if (entry.name === 'package.json') out.manifests.push(abs);
      else if (SOURCE_EXT.has(path.extname(entry.name))) out.files.push(abs);
    }
  }
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

export interface KeyScanOptions {
  /** Only these subpaths are scanned, relative to root. Default: the whole root. */
  includeDirs?: readonly string[];
}

/** Read declared keys, read sites and published subpaths under one root. */
export function scanKeys(root: string, options: KeyScanOptions = {}): KeyScan {
  const realRoot = path.resolve(root);
  const collected = { files: [] as string[], envFiles: [] as string[], manifests: [] as string[], skipped: [] as string[] };
  for (const dir of options.includeDirs ?? ['.']) {
    const abs = path.resolve(realRoot, dir);
    if (!fs.existsSync(abs)) {
      collected.skipped.push(toPosix(path.relative(realRoot, abs)));
      continue;
    }
    walkFiles(abs, collected);
  }

  const declared: DeclaredKey[] = [];
  const envFiles: DotenvFile[] = collected.envFiles
    .map((abs) => ({ path: toPosix(path.relative(realRoot, abs)), shipped: !ENV_EXAMPLE.test(path.basename(abs)) }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const reads: EnvRead[] = [];
  const limits: string[] = [];

  for (const abs of collected.envFiles) {
    const rel = toPosix(path.relative(realRoot, abs));
    let text: string;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      collected.skipped.push(rel);
      continue;
    }
    text.split('\n').forEach((line) => {
      const m = DOTENV_LINE.exec(line);
      if (m?.[1] && KEY_RE.test(m[1])) declared.push({ key: m[1], source: rel, kind: 'dotenv' });
    });
  }

  const packageJsons: string[] = [];
  for (const abs of collected.files) {
    const rel = toPosix(path.relative(realRoot, abs));
    let text: string;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      collected.skipped.push(rel);
      continue;
    }

    // A schema module declares keys: `KEY: z.string()` inside an env module,
    // which is either a file named env*.ts or any file under an env/ directory.
    if (/(^|\/)env[^/]*\.(ts|tsx)$/.test(rel) || /\/env\//.test(`/${rel}`)) {
      text.split('\n').forEach((line) => {
        const m = SCHEMA_KEY.exec(line);
        if (m?.[1]) declared.push({ key: m[1], source: rel, kind: 'schema' });
      });
    }

    for (const { form, re } of READ_PATTERNS) {
      re.lastIndex = 0;
      for (;;) {
        const m = re.exec(text);
        if (m === null) break;
        const key = m[1];
        if (!key || !KEY_RE.test(key)) continue;
        reads.push({ file: rel, key, line: lineOf(text, m.index), form });
      }
    }

    // `const { A, B: renamed = fallback } = process.env` reads every name on
    // the left. The pattern is taken as written: an entry that is not shaped
    // like a key is skipped rather than guessed at.
    DESTRUCTURE.lastIndex = 0;
    for (;;) {
      const m = DESTRUCTURE.exec(text);
      if (m === null) break;
      const source = m[2] ?? '';
      const form: EnvReadForm = /^process\.env$/.test(source) ? 'process.env.destructured' : 'typed-env.destructured';
      for (const entry of (m[1] ?? '').split(',')) {
        const name = entry.split(':')[0]?.split('=')[0]?.trim().replace(/^\.\.\./, '') ?? '';
        if (!KEY_RE.test(name)) continue;
        reads.push({ file: rel, key: name, line: lineOf(text, m.index), form });
      }
    }

    // `process.env[NAME]` where NAME is a string constant in the same file is
    // still a read of that key; anywhere else the name is unknown and stays in
    // the limits below.
    COMPUTED.lastIndex = 0;
    for (;;) {
      const m = COMPUTED.exec(text);
      if (m === null) break;
      const name = m[1] ?? '';
      const literal = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*["']([A-Za-z_][A-Za-z0-9_]*)["']`).exec(text);
      const key = literal?.[1];
      if (key === undefined || !KEY_RE.test(key)) continue;
      reads.push({ file: rel, key, line: lineOf(text, m.index), form: 'process.env.computed' });
    }

  }
  packageJsons.push(...collected.manifests);

  // Config edges: a subpath a package.json publishes, and who imports it.
  const published: { specifier: string; subpath: string; packageJson: string }[] = [];
  for (const abs of packageJsons) {
    let pkg: { name?: string; exports?: unknown };
    try {
      pkg = JSON.parse(fs.readFileSync(abs, 'utf8')) as { name?: string; exports?: unknown };
    } catch {
      continue;
    }
    const rel = toPosix(path.relative(realRoot, abs));
    const name = pkg.name;
    const exportsMap = pkg.exports;
    if (typeof name !== 'string' || typeof exportsMap !== 'object' || exportsMap === null) continue;
    for (const subpath of Object.keys(exportsMap as Record<string, unknown>)) {
      if (!subpath.startsWith('./')) continue;
      const specifier = subpath === '.' ? name : `${name}/${subpath.slice(2)}`;
      published.push({ specifier, subpath, packageJson: rel });
    }
  }

  const config: ConfigEdge[] = [];
  if (published.length > 0) {
    const bySpecifier = new Map(published.map((p) => [p.specifier, p]));
    // A specifier counts wherever the module is named: an import, a require, a
    // dynamic import, or a test mock. `vi.mock("@acme/ui/styles")` fails to
    // resolve for the same reason an import does once the subpath is gone, and
    // three files in the key were missed until this read them.
    const specifierRe =
      /(?:from\s+|import\s*\(\s*|import\s+|require\(\s*|(?:vi|jest)\.(?:mock|doMock|unmock|importActual|importMock|requireActual|requireMock)\(\s*)["']([^"']+)["']/g;
    for (const abs of collected.files) {
      const rel = toPosix(path.relative(realRoot, abs));
      let text: string;
      try {
        text = fs.readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      specifierRe.lastIndex = 0;
      for (;;) {
        const m = specifierRe.exec(text);
        if (m === null) break;
        const hit = m[1] ? bySpecifier.get(m[1]) : undefined;
        if (hit) {
          config.push({ file: rel, specifier: hit.specifier, package_json: hit.packageJson, subpath: hit.subpath });
        }
      }
    }
  }

  limits.push('Computed keys (process.env[name]) and keys reached through a re-export are not followed; they belong in Check these.');
  limits.push('A specifier built from a string at runtime is not matched against the exports map.');
  limits.push('An env key read through a name this scan cannot resolve to a string constant stays unanswered; it is not called safe.');

  const dedupe = <T>(items: T[], keyOf: (item: T) => string): T[] => {
    const seen = new Set<string>();
    return items.filter((item) => {
      const k = keyOf(item);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  return {
    env_files: envFiles,
    declared: dedupe(declared, (d) => `${d.key}\u0000${d.source}`).sort((a, b) => a.key.localeCompare(b.key) || a.source.localeCompare(b.source)),
    reads: dedupe(reads, (r) => `${r.file}\u0000${r.key}\u0000${r.line}`).sort((a, b) => a.key.localeCompare(b.key) || a.file.localeCompare(b.file)),
    config: dedupe(config, (c) => `${c.file}\u0000${c.specifier}`).sort((a, b) => a.specifier.localeCompare(b.specifier) || a.file.localeCompare(b.file)),
    skipped: collected.skipped.sort(),
    limits,
  };
}

export type KeyRemovalVerdict = 'raw-reads-survive' | 'raw-reads-break' | 'unknown';

/**
 * Which change is being asked about. Removing a key from a schema and removing
 * the variable from the environment are two different changes with two
 * different answers, and the tool cannot decide which one happened by looking
 * at the repository. The caller has to say.
 */
export type KeyChangeKind = 'schema-only' | 'schema-and-environment';

export interface KeyRemovalJudgement {
  key: string;
  declared_in_schema: boolean;
  declared_in_shipped_dotenv: string[];
  declared_in_example: string[];
  shipped_dotenv_files: number;
  verdict: KeyRemovalVerdict;
  reason: string;
}

/**
 * What a raw `process.env.KEY` read does when the key leaves the schema.
 *
 * This is the cross-edge question a single-edge tool cannot answer: the schema
 * says the key is gone, and the environment says whether the variable is still
 * there. A typed `env.KEY` read breaks either way, because the schema is what
 * types it. A raw read only loses its value if the variable is gone from the
 * environment too.
 *
 * The rule, and where it refuses to guess:
 *  - the key is in a shipped dotenv file: the variable survives, so a raw read
 *    still works -> raw-reads-survive.
 *  - shipped dotenv files exist and none of them declares the key: the variable
 *    is gone -> raw-reads-break.
 *  - there is no shipped dotenv file at all, or the key only appears in an
 *    example file: the environment is not in the repository (a platform sets it),
 *    so neither can be established -> unknown, which belongs in Check these.
 */
export function judgeKeyRemoval(
  scan: KeyScan,
  key: string,
  change: KeyChangeKind = 'schema-only'
): KeyRemovalJudgement {
  const declared = scan.declared.filter((d) => d.key === key);
  const shippedFiles = scan.env_files.filter((f) => f.shipped);
  const inShipped = declared.filter((d) => d.kind === 'dotenv' && scan.env_files.some((f) => f.shipped && f.path === d.source)).map((d) => d.source);
  const inExample = declared.filter((d) => d.kind === 'dotenv' && scan.env_files.some((f) => !f.shipped && f.path === d.source)).map((d) => d.source);
  const inSchema = declared.some((d) => d.kind === 'schema');
  const base = {
    key,
    declared_in_schema: inSchema,
    declared_in_shipped_dotenv: [...new Set(inShipped)].sort(),
    declared_in_example: [...new Set(inExample)].sort(),
    shipped_dotenv_files: shippedFiles.length,
  };
  // A schema-only change never touches the environment, so a raw read keeps its
  // value whatever the repository ships. This is the case the tool used to
  // abstain on and should not have: it was answering a question about the
  // environment that the change never asked.
  if (change === 'schema-only') {
    return { ...base, verdict: 'raw-reads-survive', reason: `the change removes ${key} from the schema only, so process.env still carries it and a raw read keeps its value` };
  }
  if (inShipped.length > 0) {
    return { ...base, verdict: 'raw-reads-survive', reason: `${key} is still set in ${[...new Set(inShipped)].join(', ')}, so a raw read keeps its value` };
  }
  if (inExample.length > 0) {
    return { ...base, verdict: 'unknown', reason: `${key} appears only in ${[...new Set(inExample)].join(', ')}, which documents it rather than setting it` };
  }
  // A shipped .env that declares no keys at all is a placeholder, not evidence
  // that the environment is empty.
  const shippedKeyCount = scan.declared.filter(
    (d) => d.kind === 'dotenv' && scan.env_files.some((f) => f.shipped && f.path === d.source)
  ).length;
  if (shippedKeyCount === 0) {
    return { ...base, verdict: 'unknown', reason: `the shipped .env files declare no keys at all, so whether ${key} is still in the environment cannot be established here` };
  }
  if (shippedFiles.length === 0) {
    return { ...base, verdict: 'unknown', reason: `the repository ships no .env file, so whether ${key} is still in the environment cannot be established here` };
  }
  return { ...base, verdict: 'raw-reads-break', reason: `no .env file in the repository sets ${key}, so a raw read loses its value` };
}

/** Who breaks when a declared key disappears: every file that reads it. */
export function readersOfKey(scan: KeyScan, key: string): EnvRead[] {
  return scan.reads.filter((r) => r.key === key);
}

/** Who breaks when a published subpath leaves the exports map. */
export function importersOfSubpath(scan: KeyScan, subpath: string): ConfigEdge[] {
  const wanted = subpath.startsWith('./') ? subpath : `./${subpath}`;
  return scan.config.filter((c) => c.subpath === wanted);
}

/** One line per edge, for a human or a brief. */
export function keyScanSummary(scan: KeyScan): string {
  const keys = new Set(scan.declared.map((d) => d.key));
  const readKeys = new Set(scan.reads.map((r) => r.key));
  const unread = [...keys].filter((k) => !readKeys.has(k));
  const undeclared = [...readKeys].filter((k) => !keys.has(k));
  return [
    `declared keys: ${keys.size} (${scan.declared.filter((d) => d.kind === 'dotenv').length} from dotenv files, ${scan.declared.filter((d) => d.kind === 'schema').length} from schema modules)`,
    `read sites: ${scan.reads.length} across ${new Set(scan.reads.map((r) => r.file)).size} file(s)`,
    `declared but never read: ${unread.length}`,
    `read but never declared: ${undeclared.length}`,
    `published subpaths imported: ${scan.config.length} edge(s) across ${new Set(scan.config.map((c) => c.file)).size} file(s)`,
  ].join('\n');
}
