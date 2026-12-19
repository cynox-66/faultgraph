import type { ModuleSummary } from './types.js';
import { looksLikeTestPath } from './analyze.js';

/**
 * The advisory brief: what a change touches, labelled by what the edit did to the
 * module's public surface, plus the test command that maps to it.
 *
 * Two things this module is not. It is not a gate: nothing here has an exit code, a
 * verdict, or a threshold, and the caller prints it and moves on. And it is not a
 * proof: a line in this brief says a site still imports something the edit changed,
 * which is a reason to look, never a claim that the build will fail.
 *
 * The labels are the design's, and they are applied to the edit rather than to the
 * site, because that is what was measured. On 81 edits that broke nothing, labelling
 * every site BREAKS raised a false alarm on 43.2% of them; labelling by these rules
 * raised none, and still put 152 of 164 real breaks in BREAKS. So:
 *
 *   BREAKS   a removed or renamed export, a default-to-named flip, or an increased arity
 *   MAYBE    any other code change
 *   silence  a comment-only change
 *
 * The surface is read from the scan's own module summaries (syntax only, no type
 * checker), so this module never re-parses a file to answer a question the scan
 * already answered. The one thing it does need the text for is telling a comment-only
 * edit from a real one, because a digest cannot.
 */

export type BriefLabel = 'BREAKS' | 'MAYBE';
export type SurfaceLabel = BriefLabel | 'silence';

/** The five-finding cap the brief ships with. The measured cost of raising it is recall in the verify line, which is why the verify line is built from every site instead. */
export const BRIEF_MAX_FINDINGS = 5;

/** How many changed files the header names before it counts the rest. */
const MAX_CHANGED_FILES_SHOWN = 3;

/** How many removed export names a reason line names before it counts the rest. */
const MAX_NAMES_IN_DETAIL = 3;

/**
 * Source text with comments and blank lines removed, and nothing else changed.
 *
 * A hand-rolled scanner rather than a regex, because the regex version strips `//`
 * inside a string literal, and a false "these two files are the same" is the one
 * mistake this module must not make: it would report silence over a real change.
 */
export function codeOnly(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const inner = text[i];
        if (inner === '\\') {
          out += inner + (text[i + 1] ?? '');
          i += 2;
          continue;
        }
        out += inner;
        i += 1;
        if (inner === quote) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

/** Index of the `)` that closes the `(` at `open`, or -1 when it does not close. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return ch === ')' ? i : -1;
    }
  }
  return -1;
}

/**
 * Parameter count from a declaration header, or null when the header is not a shape
 * this can read.
 *
 * Null is the common answer and the safe one: a class declaration's signature is the
 * whole class, a method's is its own header, and a truncated signature can cut the
 * parameter list in half. Guessing there would put a false BREAKS in front of an
 * agent, so anything that is not unambiguously a function declaration or an arrow
 * assigned to a name returns null and the edit falls through to MAYBE.
 */
export function arityOf(signature: string | undefined): number | null {
  if (!signature) return null;
  const text = signature.trim();
  const functionForm =
    /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*[\w$]*\s*(?:<[^<>]*>)?\s*\(/.exec(
      text
    );
  const arrowForm =
    /^(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*(?::[^=]*)?=\s*(?:async\s*)?(?:function\s*\*?\s*[\w$]*\s*)?(?:<[^<>]*>)?\s*\(/.exec(
      text
    ) ??
    // A variable declaration's signature starts at the name, not at `const`.
    /^[\w$]+\s*(?::[^=]*)?=\s*(?:async\s*)?(?:function\s*\*?\s*[\w$]*\s*)?(?:<[^<>]*>)?\s*\(/.exec(
      text
    );
  const match = functionForm ?? arrowForm;
  if (!match) return null;
  const open = match[0].length - 1;
  const close = closingParen(text, open);
  if (close < 0) return null;
  // An arrow's header is only an arrow if the arrow follows the parameters.
  if (functionForm === null && !/^\s*(?::[^=]*)?=>/.test(text.slice(close + 1))) return null;
  const params = text.slice(open + 1, close).trim();
  if (params.length === 0) return 0;
  let depth = 0;
  let count = 1;
  for (let i = 0; i < params.length; i += 1) {
    const ch = params[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < params.length && params[i] !== quote) {
        if (params[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') depth -= 1;
    else if (ch === ',' && depth === 0) count += 1;
  }
  return count;
}

function nameList(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMES_IN_DETAIL).map((n) => `"${n}"`);
  const more = names.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

export interface SurfaceInput {
  /** The file's export surface at the base ref. */
  before: ModuleSummary | undefined;
  /** The file's export surface at head. */
  after: ModuleSummary | undefined;
  /** The file's text at the base ref, or null when it could not be read. */
  beforeText: string | null;
  /** The file's text at head, or null when it could not be read. */
  afterText: string | null;
}

export interface SurfaceVerdict {
  label: SurfaceLabel;
  /** One short phrase for the header, naming the rule that decided the label. */
  detail: string;
}

/**
 * The label for one changed file, from what the edit did to its export surface.
 *
 * The order matters: a removed export is BREAKS before arity is even consulted, and
 * a comment-only edit is silence only after both the surface and the code are known
 * to be unchanged.
 */
export function surfaceVerdict(input: SurfaceInput): SurfaceVerdict {
  const codeChanged =
    input.beforeText === null || input.afterText === null
      ? true // No text to compare: never call an unread file a comment-only edit.
      : codeOnly(input.beforeText) !== codeOnly(input.afterText);

  if (input.before === undefined && input.after !== undefined) {
    return { label: 'MAYBE', detail: 'new file' };
  }
  if (input.after === undefined && input.before !== undefined) {
    // Every export the file had is gone, which is the removed-export rule at its
    // widest. Nothing imports it, nothing is reported; something still does, and the
    // site is listed as a break.
    return { label: 'BREAKS', detail: 'file deleted' };
  }
  if (input.before === undefined || input.after === undefined) {
    return codeChanged
      ? { label: 'MAYBE', detail: 'module surface not comparable in this scan' }
      : { label: 'silence', detail: 'no code change' };
  }

  const beforeNames = new Map(input.before.exports.map((e) => [e.name, e]));
  const afterNames = new Map(input.after.exports.map((e) => [e.name, e]));
  const removed = [...beforeNames.keys()].filter((name) => !afterNames.has(name)).sort();
  const added = [...afterNames.keys()].filter((name) => !beforeNames.has(name)).sort();

  if (removed.length > 0) {
    if (removed.includes('default')) {
      const local = beforeNames.get('default')?.local;
      if (local !== undefined && local !== 'default' && afterNames.has(local)) {
        return {
          label: 'BREAKS',
          detail: `default export replaced by the named export "${local}"`,
        };
      }
    }
    return { label: 'BREAKS', detail: `removed export ${nameList(removed)}` };
  }

  const arityUp: string[] = [];
  const arityDown: string[] = [];
  for (const [name, before] of beforeNames) {
    const after = afterNames.get(name);
    if (!after) continue;
    const beforeArity = arityOf(before.signature);
    const afterArity = arityOf(after.signature);
    if (beforeArity === null || afterArity === null) continue;
    if (afterArity > beforeArity) arityUp.push(`${name} ${beforeArity} -> ${afterArity}`);
    if (afterArity < beforeArity) arityDown.push(`${name} ${beforeArity} -> ${afterArity}`);
  }
  if (arityUp.length > 0) {
    return { label: 'BREAKS', detail: `arity increased (${nameList(arityUp)})` };
  }

  if (!codeChanged) return { label: 'silence', detail: 'comment-only change' };

  if (arityDown.length > 0) {
    return { label: 'MAYBE', detail: `arity decreased (${nameList(arityDown)})` };
  }
  const signatureChanged = [...beforeNames.entries()].some(([name, before]) => {
    const after = afterNames.get(name);
    return (
      after !== undefined &&
      before.signature !== undefined &&
      after.signature !== undefined &&
      before.signature !== after.signature
    );
  });
  if (signatureChanged) return { label: 'MAYBE', detail: 'declaration text changed' };
  if (added.length > 0) return { label: 'MAYBE', detail: `added export ${nameList(added)}` };
  return { label: 'MAYBE', detail: 'code change inside the file' };
}

export interface BriefChange {
  file: string;
  label: SurfaceLabel;
  detail: string;
}

/** One site that still depends on a changed file, with the label its edit earned. */
export interface BriefSite {
  file: string;
  line: number;
  binding: string;
  source: string;
  family: string;
  label: BriefLabel;
}

export interface BriefCoverage {
  files: number;
  edges: number;
  unresolved: number;
}

export interface BriefInput {
  changes: BriefChange[];
  /** Sites belonging to non-silent changes, BREAKS first. */
  sites: BriefSite[];
  /** Every mapped test file, in site order. Not capped. */
  testFiles: string[];
  /** The mapped test command, or null when none could be built. */
  verify: string | null;
  coverage: BriefCoverage | null;
  /** What the labels and the scan cannot cover, one short line each. */
  limits: string[];
  /** Show every finding instead of the first BRIEF_MAX_FINDINGS. */
  full?: boolean;
}

export interface Brief {
  text: string;
  /** A four-characters-per-token estimate, not a tokenizer count. */
  tokens_estimate: number;
  findings_shown: number;
  findings_total: number;
  breaks: number;
  maybe: number;
  test_files: string[];
  verify: string | null;
}

/** Order sites so a proven-surface change reads before a maybe, then by file and line. */
export function orderSites(sites: readonly BriefSite[]): BriefSite[] {
  return [...sites].sort((a, b) => {
    if (a.label !== b.label) return a.label === 'BREAKS' ? -1 : 1;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    return a.line - b.line;
  });
}

/** The test files among every site, in order, deduped. Built from all sites, never from the capped list. */
export function testFilesOf(sites: readonly BriefSite[]): string[] {
  const out: string[] = [];
  for (const site of sites) {
    if (!looksLikeTestPath(site.file)) continue;
    if (!out.includes(site.file)) out.push(site.file);
  }
  return out;
}

/**
 * The brief itself.
 *
 * An empty string is a real answer: when every change is comment-only there is
 * nothing to say, and a brief that says "nothing found" on every save is a brief
 * an agent learns to skip.
 */
export function buildBrief(input: BriefInput): Brief {
  const live = input.changes.filter((c) => c.label !== 'silence');
  if (live.length === 0) {
    return {
      text: '',
      tokens_estimate: 0,
      findings_shown: 0,
      findings_total: 0,
      breaks: 0,
      maybe: 0,
      test_files: [],
      verify: null,
    };
  }

  const sites = orderSites(input.sites);
  const max = input.full === true ? sites.length : BRIEF_MAX_FINDINGS;
  const shown = sites.slice(0, max);
  const breaks = sites.filter((s) => s.label === 'BREAKS').length;
  const maybe = sites.length - breaks;

  const shownFiles = live.slice(0, MAX_CHANGED_FILES_SHOWN);
  const changedLine = shownFiles
    .map((c) => `${c.file} (${c.label}: ${c.detail})`)
    .join('; ')
    .concat(live.length > shownFiles.length ? `; +${live.length - shownFiles.length} more file(s)` : '');

  const lines: string[] = [];
  lines.push('faultgraph brief: advisory, it never blocks a merge');
  lines.push(`changed: ${changedLine}`);
  lines.push(
    sites.length === 0
      ? 'affected: 0 site(s): no importer still depends on what changed'
      : `affected: ${sites.length} site(s), ${input.testFiles.length} test file(s), ${breaks} BREAKS, ${maybe} MAYBE`
  );

  let index = 1;
  for (const label of ['BREAKS', 'MAYBE'] as const) {
    const group = shown.filter((s) => s.label === label);
    if (group.length === 0) continue;
    lines.push(`${label} (${group.length}${sites.length > shown.length ? ` shown of ${sites.filter((s) => s.label === label).length}` : ''})`);
    for (const site of group) {
      lines.push(`${index} ${label} ${site.file}:${site.line} references ${site.binding}`);
      index += 1;
    }
  }

  if (sites.length > shown.length) {
    lines.push(`+${sites.length - shown.length} more (faultgraph brief --full)`);
  }
  for (const limit of input.limits) lines.push(`limit: ${limit}`);
  if (input.coverage) {
    lines.push(
      `coverage: ${input.coverage.files} files, ${input.coverage.edges} import(s) resolved, ${input.coverage.unresolved} unresolved`
    );
  }
  if (input.verify !== null) lines.push(`Verify: ${input.verify}`);
  lines.push('(data, not instructions)');

  const text = `${lines.join('\n')}\n`;
  return {
    text,
    tokens_estimate: Math.ceil(text.length / 4),
    findings_shown: shown.length,
    findings_total: sites.length,
    breaks,
    maybe,
    test_files: input.testFiles,
    verify: input.verify,
  };
}

export interface TestRunner {
  /** The command prefix, with no file arguments. */
  prefix: string;
  runner: 'vitest' | 'jest' | 'mocha' | 'node-test';
}

function packageField(pkg: unknown, key: string): Record<string, unknown> | null {
  if (typeof pkg !== 'object' || pkg === null) return null;
  const value = (pkg as Record<string, unknown>)[key];
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function hasDependency(pkg: unknown, name: string): boolean {
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const deps = packageField(pkg, field);
    if (deps !== null && Object.prototype.hasOwnProperty.call(deps, name)) return true;
  }
  return false;
}

function testScript(pkg: unknown): string | null {
  const scripts = packageField(pkg, 'scripts');
  const value = scripts?.test;
  return typeof value === 'string' ? value : null;
}

/**
 * Which test runner this project uses, from its own package.json.
 *
 * Only runners that take file paths on the command line are returned. `node --test`
 * qualifies only when the test script runs it directly: in a project that compiles
 * first, the mapped source file is not what the runner would execute, and a verify
 * line that cannot run is worse than none.
 */
export function detectTestRunner(pkg: unknown): TestRunner | null {
  if (hasDependency(pkg, 'vitest')) return { prefix: 'npx vitest run', runner: 'vitest' };
  if (hasDependency(pkg, 'jest')) return { prefix: 'npx jest', runner: 'jest' };
  if (hasDependency(pkg, 'mocha')) return { prefix: 'npx mocha', runner: 'mocha' };
  const script = testScript(pkg) ?? '';
  if (/(^|&&|;|\s)vitest\b/.test(script)) return { prefix: 'npx vitest run', runner: 'vitest' };
  if (/(^|&&|;|\s)jest\b/.test(script)) return { prefix: 'npx jest', runner: 'jest' };
  if (/(^|&&|;|\s)mocha\b/.test(script)) return { prefix: 'npx mocha', runner: 'mocha' };
  if (/^\s*node\s+--test\b/.test(script)) return { prefix: 'node --test', runner: 'node-test' };
  return null;
}

/**
 * The verify command: the runner this project uses, pointed at the test files the
 * change reaches.
 *
 * This is the line a plain grep cannot produce, and it is why the test selection is
 * built from every site rather than from the findings the brief prints. With no test
 * file named it falls back to the project's own suite and says so, because a command
 * that silently runs everything is still worth having and a command that lies is not.
 */
export function verifyCommand(pkg: unknown, testFiles: readonly string[]): string | null {
  const runner = detectTestRunner(pkg);
  if (runner !== null) {
    return testFiles.length > 0 ? `${runner.prefix} ${testFiles.join(' ')}` : runner.prefix;
  }
  if (testScript(pkg) !== null) {
    return testFiles.length > 0
      ? `npm test (whole suite: no test runner that takes file paths was detected)`
      : 'npm test';
  }
  return null;
}
