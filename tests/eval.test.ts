import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANSWER_KEY_SCHEMA,
  CANDIDATE_ANSWERS_SCHEMA,
  loadAnswerKeyDirectory,
  validateAnswerKey,
  validateCandidateAnswers,
} from '../src/eval/key.js';
import type { AnswerKey, CandidateAnswers } from '../src/eval/key.js';
import { inScope, scoreKey } from '../src/eval/score.js';
import { formatMarkdown, formatScoreTable } from '../src/eval/report.js';

function keyWith(cases: AnswerKey['cases']): AnswerKey {
  return {
    schema: ANSWER_KEY_SCHEMA,
    written_at: '2026-12-16',
    reading: ['test fixture'],
    repos: [
      {
        id: 'repo',
        url: 'https://github.com/example/repo',
        commit: 'a'.repeat(40),
        language: 'TypeScript',
        why: 'fixture',
      },
    ],
    cases,
  };
}

function baseCase(overrides: Partial<AnswerKey['cases'][number]> = {}): AnswerKey['cases'][number] {
  return {
    id: 'case-01',
    repo: 'repo',
    edge_type: 'import',
    scope: { include: ['src'], note: 'fixture scope' },
    change: { kind: 'file_moved', summary: 'a file moves', detail: 'src/a.ts -> src/b.ts' },
    oracle: {
      kind: 'oracle',
      name: 'ts-module-resolve',
      command: 'node eval/oracles/ts-module-resolve.mjs',
      log: 'eval/logs/example.json',
      recorded_at: '2026-12-16',
    },
    expected: [
      { file: 'src/one.ts', verdict: 'will_break', reason: 'imports src/a' },
      { file: 'src/two.ts', verdict: 'will_break', reason: 'imports src/a' },
    ],
    ...overrides,
  };
}

describe('answer key validation', () => {
  it('accepts a well-formed case', () => {
    assert.deepEqual(validateAnswerKey(keyWith([baseCase()])), []);
  });

  it('refuses a case with no scope', () => {
    const broken = baseCase();
    // @ts-expect-error deliberately removing a required field
    delete broken.scope;
    const issues = validateAnswerKey(keyWith([broken]));
    assert.ok(issues.some((i) => i.where.endsWith('.scope')), JSON.stringify(issues));
  });

  it('refuses an oracle case that does not record its command and log', () => {
    const broken = baseCase({
      oracle: { kind: 'oracle', name: 'ts-module-resolve', recorded_at: '2026-12-16' },
    });
    const issues = validateAnswerKey(keyWith([broken]));
    assert.ok(issues.some((i) => i.where.endsWith('.oracle.command')));
    assert.ok(issues.some((i) => i.where.endsWith('.oracle.log')));
  });

  it('refuses a judgement case that does not say why no oracle was available', () => {
    const broken = baseCase({ oracle: { kind: 'judgement', name: 'hand-read', recorded_at: '2026-12-16' } });
    const issues = validateAnswerKey(keyWith([broken]));
    assert.ok(issues.some((i) => i.where.endsWith('.oracle.note')));
  });

  it('refuses duplicate case ids and duplicate files inside a case', () => {
    const dupIds = validateAnswerKey(keyWith([baseCase(), baseCase()]));
    assert.ok(dupIds.some((i) => /duplicate case id/.test(i.message)));

    const dupFiles = validateAnswerKey(
      keyWith([
        baseCase({
          expected: [
            { file: 'src/one.ts', verdict: 'will_break', reason: 'a' },
            { file: 'src/one.ts', verdict: 'not_affected', reason: 'b' },
          ],
        }),
      ])
    );
    assert.ok(dupFiles.some((i) => /duplicate file/.test(i.message)));
  });

  it('refuses a case that names no will_break file', () => {
    const issues = validateAnswerKey(
      keyWith([baseCase({ expected: [{ file: 'src/one.ts', verdict: 'not_affected', reason: 'x' }] })])
    );
    assert.ok(issues.some((i) => /at least one file as will_break/.test(i.message)));
  });

  it('refuses an unknown edge type and a bad verdict', () => {
    const badEdge = validateAnswerKey(
      // @ts-expect-error deliberately invalid edge type
      keyWith([baseCase({ edge_type: 'service' })])
    );
    assert.ok(badEdge.some((i) => i.where.endsWith('.edge_type')));

    const badVerdict = validateAnswerKey(
      keyWith([
        baseCase({
          // @ts-expect-error deliberately invalid verdict
          expected: [{ file: 'src/one.ts', verdict: 'breaks', reason: 'x' }],
        }),
      ])
    );
    assert.ok(badVerdict.some((i) => i.where.includes('.verdict')));
  });

  it('validates candidate answers, refusing duplicate case ids and unknown verdicts', () => {
    assert.deepEqual(
      validateCandidateAnswers({
        schema: CANDIDATE_ANSWERS_SCHEMA,
        cases: [{ id: 'case-01', answers: [{ file: 'src/one.ts', verdict: 'will_break' }] }],
      }),
      []
    );
    const issues = validateCandidateAnswers({
      schema: CANDIDATE_ANSWERS_SCHEMA,
      cases: [
        { id: 'case-01', answers: [{ file: 'src/one.ts', verdict: 'will_break' }] },
        { id: 'case-01', answers: [] },
        { id: 'case-02', answers: [{ file: 'src/x.ts', verdict: 'maybe' }] },
      ],
    });
    assert.ok(issues.some((i) => /duplicate case id/.test(i.message)));
    assert.ok(issues.some((i) => i.where.includes('.verdict')));
  });
});

describe('scoring', () => {
  const key = keyWith([baseCase()]);

  it('counts a file the answer never mentions as unanswered, never as not_affected', () => {
    const answers: CandidateAnswers = {
      schema: CANDIDATE_ANSWERS_SCHEMA,
      cases: [{ id: 'case-01', answers: [{ file: 'src/one.ts', verdict: 'will_break' }] }],
    };
    const report = scoreKey(key, answers);
    const c = report.cases[0];
    assert.ok(c);
    assert.equal(c.truePositives, 1);
    assert.equal(c.unanswered, 1);
    assert.equal(c.falseNotAffected, 0);
    assert.equal(c.recall, 0.5);
    assert.equal(c.precision, 1);
  });

  it('counts an explicit not_affected on a file that breaks as its own error class', () => {
    const answers: CandidateAnswers = {
      schema: CANDIDATE_ANSWERS_SCHEMA,
      cases: [
        {
          id: 'case-01',
          answers: [
            { file: 'src/one.ts', verdict: 'will_break' },
            { file: 'src/two.ts', verdict: 'not_affected' },
          ],
        },
      ],
    };
    const report = scoreKey(key, answers);
    const c = report.cases[0];
    assert.ok(c);
    assert.equal(c.falseNotAffected, 1);
    assert.equal(c.falseNotAffectedRate, 0.5);
    assert.equal(c.unanswered, 0);
  });

  it('counts a file outside the scope neither as a hit nor as a false positive', () => {
    const answers: CandidateAnswers = {
      schema: CANDIDATE_ANSWERS_SCHEMA,
      cases: [
        {
          id: 'case-01',
          answers: [
            { file: 'src/one.ts', verdict: 'will_break' },
            { file: 'src/two.ts', verdict: 'will_break' },
            { file: 'docs/readme.md', verdict: 'will_break' },
          ],
        },
      ],
    };
    const report = scoreKey(key, answers);
    const c = report.cases[0];
    assert.ok(c);
    assert.equal(c.outOfScope, 1);
    assert.equal(c.falsePositives, 0);
    assert.equal(c.precision, 1);
  });

  it('measures abstention over the files the answer did name', () => {
    const answers: CandidateAnswers = {
      schema: CANDIDATE_ANSWERS_SCHEMA,
      cases: [
        {
          id: 'case-01',
          answers: [
            { file: 'src/one.ts', verdict: 'check_these' },
            { file: 'src/two.ts', verdict: 'will_break' },
          ],
        },
      ],
    };
    const report = scoreKey(key, answers);
    const c = report.cases[0];
    assert.ok(c);
    assert.equal(c.checkThese, 1);
    assert.equal(c.abstention, 0.5);
  });

  it('keeps judgement cases out of the verified table', () => {
    const mixed = keyWith([
      baseCase(),
      baseCase({
        id: 'case-02',
        oracle: { kind: 'judgement', name: 'hand-read', recorded_at: '2026-12-16', note: 'no oracle available' },
      }),
    ]);
    const report = scoreKey(mixed, { schema: CANDIDATE_ANSWERS_SCHEMA, cases: [] });
    const importVerified = report.verified.find((r) => r.edgeType === 'import');
    const importJudgement = report.judgement.find((r) => r.edgeType === 'import');
    assert.ok(importVerified);
    assert.ok(importJudgement);
    assert.equal(importVerified.verifiedCases, 1);
    assert.equal(importVerified.judgementCases, 0);
    assert.equal(importJudgement.judgementCases, 1);
    assert.equal(report.totals.verifiedCases, 1);
    assert.equal(report.totals.judgementCases, 1);
  });

  it('prints a dash, not a zero, for a number nothing measured', () => {
    const report = scoreKey(key, { schema: CANDIDATE_ANSWERS_SCHEMA, cases: [] });
    const table = formatScoreTable(report);
    assert.ok(table.includes('VERIFIED'));
    assert.ok(table.includes('JUDGEMENT'));
    const markdown = formatMarkdown(report);
    assert.ok(markdown.includes('A `-` cell means nothing was measured there. It is not a zero.'));
  });

  it('counts a file the oracle could not read whole neither way', () => {
    const blind = baseCase({
      scope: {
        include: ['src'],
        exclude: [{ file: 'src/three.ts', reason: 'Postgres could not resolve 2 of its statements' }],
        note: 'fixture scope',
      },
    });
    assert.equal(inScope(blind, 'src/three.ts'), false);
    assert.equal(inScope(blind, 'src/one.ts'), true);

    const answers: CandidateAnswers = {
      schema: CANDIDATE_ANSWERS_SCHEMA,
      cases: [
        {
          id: 'case-01',
          answers: [
            { file: 'src/one.ts', verdict: 'will_break' },
            { file: 'src/three.ts', verdict: 'will_break' },
          ],
        },
      ],
    };
    const report = scoreKey(keyWith([blind]), answers);
    const c = report.cases[0];
    assert.ok(c);
    assert.equal(c.outOfScope, 1);
    assert.equal(c.falsePositives, 0);
    assert.equal(c.truePositives, 1);
    assert.equal(c.unanswered, 1);
  });

  it('matches a scope prefix on a path boundary only', () => {
    const c = baseCase();
    assert.equal(inScope(c, 'src/one.ts'), true);
    assert.equal(inScope(c, 'srcs/one.ts'), false);
    assert.equal(inScope(c, './src/one.ts'), true);
    assert.equal(inScope(c, 'docs/one.ts'), false);
  });
});

describe('the committed answer key', () => {
  const dir = path.resolve('eval/answer-key');

  it('exists and validates', () => {
    const { key, files } = loadAnswerKeyDirectory(dir);
    assert.ok(files.length >= 1);
    assert.equal(key.schema, ANSWER_KEY_SCHEMA);
    assert.ok(key.cases.length >= 1);
  });

  it('points every oracle case at a log that exists in the repository', () => {
    const { key } = loadAnswerKeyDirectory(dir);
    for (const c of key.cases) {
      if (c.oracle.kind !== 'oracle') continue;
      const log = path.resolve(c.oracle.log ?? '');
      assert.ok(fs.existsSync(log), `${c.id}: missing oracle log ${c.oracle.log}`);
    }
  });

  it('gives every case a scope note and every expected file a reason', () => {
    const { key } = loadAnswerKeyDirectory(dir);
    for (const c of key.cases) {
      assert.ok(c.scope.note.length > 10, `${c.id}: scope note too thin`);
      for (const e of c.expected) {
        assert.ok(e.reason.length > 10, `${c.id}/${e.file}: reason too thin`);
      }
    }
  });

  it('keeps every case id unique across the whole key', () => {
    const { key } = loadAnswerKeyDirectory(dir);
    const ids = key.cases.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length);
  });
});
