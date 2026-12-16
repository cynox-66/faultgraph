import fs from 'node:fs';
import path from 'node:path';

/**
 * The answer key: a fixed set of real changes in real repositories, each with
 * the correct blast radius established before the code that answers the
 * question exists.
 *
 * Two things this format is strict about, because the score is worthless
 * without them:
 *
 * 1. Every case says how its answer was established. `oracle` means a route
 *    that does not read faultgraph's own graph (a compiler, a database, the
 *    repository's own validation). `judgement` means a person read the code and
 *    wrote the answer down. Only oracle cases are allowed into the verified
 *    score; judgement cases are reported beside it, never inside it.
 * 2. Every expected file names the verdict in the same three words the tool
 *    uses, so a candidate answer can be compared without translation.
 */

export const ANSWER_KEY_SCHEMA = 'answer-key/1';
export const CANDIDATE_ANSWERS_SCHEMA = 'candidate-answers/1';

/** The five edge types stage one scores separately. */
export const EDGE_TYPES = ['import', 'env', 'config', 'schema', 'raw_sql'] as const;
export type EdgeType = (typeof EDGE_TYPES)[number];

/** The three words an answer uses, in the tool's own vocabulary. */
export const VERDICTS = ['will_break', 'check_these', 'not_affected'] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface AnswerKeyRepo {
  /** Short id used by cases, e.g. "immich". */
  id: string;
  url: string;
  /** Full 40-character commit the key was written against. */
  commit: string;
  language: string;
  /** Why this repository is in the key. */
  why: string;
}

export interface AnswerKeyOracle {
  kind: 'oracle' | 'judgement';
  /** Which route produced the answer. */
  name: string;
  /** The exact command that was run, when there was one. */
  command?: string;
  /** Path to the saved output, relative to the repository root. */
  log?: string;
  /** ISO date the answer was established. */
  recorded_at: string;
  /** What the route can and cannot see. */
  note?: string;
}

export interface AnswerKeyExpectation {
  /** Repository-relative path, forward slashes, no leading "./". */
  file: string;
  verdict: Verdict;
  /** One line: why this file is in this bucket. */
  reason: string;
}

export interface AnswerKeyScope {
  /**
   * Repository-relative path prefixes the key covers. A candidate answer for a
   * file outside every prefix is out of scope and is scored neither way: the
   * oracle could not see that file, so counting it as a false positive would
   * punish an answer for the key's blindness rather than for being wrong.
   */
  include: string[];
  /**
   * Files inside the prefixes the oracle could not read whole. A file lands here
   * when the oracle could not resolve every statement in it before the change:
   * it cannot say the file is unaffected, so it says nothing, and an answer
   * about it is scored neither way. Every entry carries the reason from the
   * oracle's own log.
   */
  exclude?: { file: string; reason: string }[];
  /** Why the scope stops where it does. */
  note: string;
}

export interface AnswerKeyCase {
  id: string;
  repo: string;
  edge_type: EdgeType;
  scope: AnswerKeyScope;
  /**
   * What the change assumes before it means anything, and how that was checked.
   *
   * A field rename only breaks a database read if the field is not pinned to a
   * different column by `@map`; a file move only breaks an import if the
   * resolver the project uses follows the moved path. A case that skips this is
   * one premise away from being silently wrong, so the format asks for the check
   * rather than leaving it to whoever remembers.
   */
  premise?: { check: string; result: string }[];
  change: {
    kind: string;
    /** One line a reader can understand without opening the repo. */
    summary: string;
    /** The concrete edit, e.g. the ALTER statement or the file move. */
    detail: string;
  };
  oracle: AnswerKeyOracle;
  expected: AnswerKeyExpectation[];
  /**
   * What this case does not cover, when the oracle cannot see part of the
   * blast radius. Empty for a complete case.
   */
  scope_note?: string;
}

export interface AnswerKey {
  schema: typeof ANSWER_KEY_SCHEMA;
  written_at: string;
  /** How this key reads the build plan, including any judgement calls. */
  reading: string[];
  repos: AnswerKeyRepo[];
  cases: AnswerKeyCase[];
}

export interface CandidateAnswer {
  file: string;
  verdict: Verdict;
  reason?: string;
}

export interface CandidateCase {
  id: string;
  answers: CandidateAnswer[];
}

export interface CandidateAnswers {
  schema: typeof CANDIDATE_ANSWERS_SCHEMA;
  cases: CandidateCase[];
}

export interface ValidationIssue {
  where: string;
  message: string;
}

const COMMIT_RE = /^[0-9a-f]{40}$/;
const CASE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalisePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Read one key file, or throw with the file named. */
export function loadAnswerKeyFile(filePath: string): AnswerKey {
  const raw = fs.readFileSync(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${filePath}: invalid JSON (${(err as Error).message})`);
  }
  const issues = validateAnswerKey(parsed);
  if (issues.length > 0) {
    throw new Error(
      `${filePath}: ${issues.length} problem(s)\n` +
        issues.map((i) => `  - ${i.where}: ${i.message}`).join('\n')
    );
  }
  return parsed as AnswerKey;
}

/**
 * Load every *.json file in a key directory, oldest schema first. A directory
 * may hold one file or several; the score treats them as one key.
 */
export function loadAnswerKeyDirectory(dir: string): { key: AnswerKey; files: string[] } {
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error(`Answer key directory not found: ${abs}`);
  }
  const files = fs
    .readdirSync(abs)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => path.join(abs, f));
  if (files.length === 0) {
    throw new Error(`No key files (*.json) in ${abs}`);
  }
  const merged: AnswerKey = {
    schema: ANSWER_KEY_SCHEMA,
    written_at: '',
    reading: [],
    repos: [],
    cases: [],
  };
  for (const file of files) {
    const key = loadAnswerKeyFile(file);
    merged.written_at = merged.written_at || key.written_at;
    merged.reading.push(...key.reading);
    merged.repos.push(...key.repos);
    merged.cases.push(...key.cases);
  }
  const issues = validateAnswerKey(merged);
  if (issues.length > 0) {
    throw new Error(
      `${abs}: merged key has ${issues.length} problem(s)\n` +
        issues.map((i) => `  - ${i.where}: ${i.message}`).join('\n')
    );
  }
  return { key: merged, files };
}

export function validateAnswerKey(input: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (where: string, message: string) => issues.push({ where, message });

  if (!isRecord(input)) {
    push('key', 'must be an object');
    return issues;
  }
  if (input.schema !== ANSWER_KEY_SCHEMA) {
    push('schema', `must be "${ANSWER_KEY_SCHEMA}"`);
  }
  if (!isNonEmptyString(input.written_at)) {
    push('written_at', 'required: the date the key was written');
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(input.written_at)) {
    push('written_at', 'must be YYYY-MM-DD');
  }
  if (!Array.isArray(input.reading) || input.reading.length === 0) {
    push('reading', 'required: how this key reads the plan, at least one line');
  }
  if (!Array.isArray(input.repos) || input.repos.length === 0) {
    push('repos', 'required: at least one repository');
  }
  const repoIds = new Set<string>();
  if (Array.isArray(input.repos)) {
    input.repos.forEach((repo, i) => {
      const where = `repos[${i}]`;
      if (!isRecord(repo)) {
        push(where, 'must be an object');
        return;
      }
      if (!isNonEmptyString(repo.id)) {
        push(`${where}.id`, 'required');
      } else if (repoIds.has(repo.id)) {
        push(`${where}.id`, `duplicate repo id "${repo.id}"`);
      } else {
        repoIds.add(repo.id);
      }
      if (!isNonEmptyString(repo.url) || !/^https:\/\/github\.com\//.test(repo.url)) {
        push(`${where}.url`, 'must be a github.com URL');
      }
      if (!isNonEmptyString(repo.commit) || !COMMIT_RE.test(repo.commit)) {
        push(`${where}.commit`, 'must be a full 40-character commit sha');
      }
      if (!isNonEmptyString(repo.language)) push(`${where}.language`, 'required');
      if (!isNonEmptyString(repo.why)) push(`${where}.why`, 'required');
    });
  }

  if (!Array.isArray(input.cases) || input.cases.length === 0) {
    push('cases', 'required: at least one case');
    return issues;
  }
  const caseIds = new Set<string>();
  (input.cases as unknown[]).forEach((c, i) => {
    const where = `cases[${i}]`;
    if (!isRecord(c)) {
      push(where, 'must be an object');
      return;
    }
    if (!isNonEmptyString(c.id) || !CASE_ID_RE.test(c.id)) {
      push(`${where}.id`, 'required, lowercase letters, digits and dashes');
    } else if (caseIds.has(c.id)) {
      push(`${where}.id`, `duplicate case id "${c.id}"`);
    } else {
      caseIds.add(c.id);
    }
    if (!isNonEmptyString(c.repo) || !repoIds.has(c.repo)) {
      push(`${where}.repo`, 'must name a repo declared at the top of the key');
    }
    if (!isNonEmptyString(c.edge_type) || !(EDGE_TYPES as readonly string[]).includes(c.edge_type)) {
      push(`${where}.edge_type`, `must be one of ${EDGE_TYPES.join(', ')}`);
    }
    if (!isRecord(c.scope)) {
      push(`${where}.scope`, 'required: the path prefixes this case covers');
    } else {
      if (!Array.isArray(c.scope.include) || c.scope.include.length === 0) {
        push(`${where}.scope.include`, 'required: at least one path prefix');
      } else {
        (c.scope.include as unknown[]).forEach((prefix, k) => {
          if (!isNonEmptyString(prefix)) push(`${where}.scope.include[${k}]`, 'must be a path prefix');
        });
      }
      if (!isNonEmptyString(c.scope.note)) {
        push(`${where}.scope.note`, 'required: why the scope stops where it does');
      }
      if (c.scope.exclude !== undefined) {
        if (!Array.isArray(c.scope.exclude)) {
          push(`${where}.scope.exclude`, 'must be an array when present');
        } else {
          (c.scope.exclude as unknown[]).forEach((entry, k) => {
            const ewhere = `${where}.scope.exclude[${k}]`;
            if (!isRecord(entry)) {
              push(ewhere, 'must be an object');
              return;
            }
            if (!isNonEmptyString(entry.file)) push(`${ewhere}.file`, 'required');
            if (!isNonEmptyString(entry.reason)) push(`${ewhere}.reason`, 'required: why the oracle is blind here');
          });
        }
      }
    }
    if (c.premise !== undefined) {
      if (!Array.isArray(c.premise)) {
        push(`${where}.premise`, 'must be an array when present');
      } else {
        (c.premise as unknown[]).forEach((entry, k) => {
          const pwhere = `${where}.premise[${k}]`;
          if (!isRecord(entry)) {
            push(pwhere, 'must be an object');
            return;
          }
          if (!isNonEmptyString(entry.check)) push(`${pwhere}.check`, 'required: the assumption, in one line');
          if (!isNonEmptyString(entry.result)) push(`${pwhere}.result`, 'required: what the check showed');
        });
      }
    }
    if (!isRecord(c.change)) {
      push(`${where}.change`, 'required');
    } else {
      for (const field of ['kind', 'summary', 'detail']) {
        if (!isNonEmptyString(c.change[field])) push(`${where}.change.${field}`, 'required');
      }
    }
    if (!isRecord(c.oracle)) {
      push(`${where}.oracle`, 'required');
    } else {
      if (c.oracle.kind !== 'oracle' && c.oracle.kind !== 'judgement') {
        push(`${where}.oracle.kind`, 'must be "oracle" or "judgement"');
      }
      if (!isNonEmptyString(c.oracle.name)) push(`${where}.oracle.name`, 'required');
      if (!isNonEmptyString(c.oracle.recorded_at) || !/^\d{4}-\d{2}-\d{2}$/.test(c.oracle.recorded_at)) {
        push(`${where}.oracle.recorded_at`, 'must be YYYY-MM-DD');
      }
      if (c.oracle.kind === 'oracle') {
        if (!isNonEmptyString(c.oracle.command)) {
          push(`${where}.oracle.command`, 'an oracle case must record the command that produced the answer');
        }
        if (!isNonEmptyString(c.oracle.log)) {
          push(`${where}.oracle.log`, 'an oracle case must save its output and point at it');
        }
      }
      if (c.oracle.kind === 'judgement' && !isNonEmptyString(c.oracle.note)) {
        push(`${where}.oracle.note`, 'a judgement case must say why no oracle was available');
      }
    }
    if (!Array.isArray(c.expected) || c.expected.length === 0) {
      push(`${where}.expected`, 'required: at least one file');
      return;
    }
    const seen = new Set<string>();
    let willBreak = 0;
    (c.expected as unknown[]).forEach((e, j) => {
      const ewhere = `${where}.expected[${j}]`;
      if (!isRecord(e)) {
        push(ewhere, 'must be an object');
        return;
      }
      if (!isNonEmptyString(e.file)) {
        push(`${ewhere}.file`, 'required');
      } else {
        const f = normalisePath(e.file);
        if (f.startsWith('/') || f.split('/').includes('..')) {
          push(`${ewhere}.file`, 'must be repository-relative');
        }
        if (seen.has(f)) push(`${ewhere}.file`, `duplicate file "${f}"`);
        seen.add(f);
      }
      if (!isNonEmptyString(e.verdict) || !(VERDICTS as readonly string[]).includes(e.verdict)) {
        push(`${ewhere}.verdict`, `must be one of ${VERDICTS.join(', ')}`);
      } else if (e.verdict === 'will_break') {
        willBreak += 1;
      }
      if (!isNonEmptyString(e.reason)) push(`${ewhere}.reason`, 'required: the reason line');
    });
    if (willBreak === 0) {
      push(`${where}.expected`, 'a case must name at least one file as will_break');
    }
  });
  return issues;
}

export function validateCandidateAnswers(input: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (where: string, message: string) => issues.push({ where, message });
  if (!isRecord(input)) {
    push('answers', 'must be an object');
    return issues;
  }
  if (input.schema !== CANDIDATE_ANSWERS_SCHEMA) {
    push('schema', `must be "${CANDIDATE_ANSWERS_SCHEMA}"`);
  }
  if (!Array.isArray(input.cases)) {
    push('cases', 'required');
    return issues;
  }
  const ids = new Set<string>();
  (input.cases as unknown[]).forEach((c, i) => {
    const where = `cases[${i}]`;
    if (!isRecord(c)) {
      push(where, 'must be an object');
      return;
    }
    if (!isNonEmptyString(c.id)) {
      push(`${where}.id`, 'required');
    } else if (ids.has(c.id)) {
      push(`${where}.id`, `duplicate case id "${c.id}"`);
    } else {
      ids.add(c.id);
    }
    if (!Array.isArray(c.answers)) {
      push(`${where}.answers`, 'required');
      return;
    }
    (c.answers as unknown[]).forEach((a, j) => {
      const awhere = `${where}.answers[${j}]`;
      if (!isRecord(a)) {
        push(awhere, 'must be an object');
        return;
      }
      if (!isNonEmptyString(a.file)) push(`${awhere}.file`, 'required');
      if (!isNonEmptyString(a.verdict) || !(VERDICTS as readonly string[]).includes(a.verdict)) {
        push(`${awhere}.verdict`, `must be one of ${VERDICTS.join(', ')}`);
      }
    });
  });
  return issues;
}

export function loadCandidateAnswers(filePath: string): CandidateAnswers {
  const raw = fs.readFileSync(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${filePath}: invalid JSON (${(err as Error).message})`);
  }
  const issues = validateCandidateAnswers(parsed);
  if (issues.length > 0) {
    throw new Error(
      `${filePath}: ${issues.length} problem(s)\n` +
        issues.map((i) => `  - ${i.where}: ${i.message}`).join('\n')
    );
  }
  return parsed as CandidateAnswers;
}
