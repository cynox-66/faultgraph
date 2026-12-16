import type {
  AnswerKey,
  AnswerKeyCase,
  CandidateAnswers,
  CandidateCase,
  EdgeType,
  Verdict,
} from './key.js';
import { EDGE_TYPES } from './key.js';

/**
 * Scoring a candidate answer against the key.
 *
 * Four numbers per edge type, exactly as the build plan names them:
 *
 * - recall on will_break: of the files that really break, how many were named.
 * - precision on will_break: of the files named, how many really break.
 * - false not-affected rate: of the files that really break, how many the
 *   answer called not_affected. This is its own error class because it is the
 *   answer an agent acts on.
 * - abstention rate: how often the answer said check_these. A tool can lift
 *   precision by abstaining, so the two numbers are read together.
 *
 * Files the answer never mentions are counted as `unanswered`, not as
 * not_affected: saying nothing is a miss, not a false claim. That distinction
 * is the whole point of the third number.
 *
 * Only cases whose oracle is `oracle` go into the verified table. Judgement
 * cases are scored the same way and reported separately; they are never pooled
 * with verified results.
 */

export interface CaseScore {
  id: string;
  repo: string;
  edgeType: EdgeType;
  verified: boolean;
  keyWillBreak: number;
  answered: number;
  unanswered: number;
  truePositives: number;
  falsePositives: number;
  missedWillBreak: number;
  falseNotAffected: number;
  checkThese: number;
  outOfScope: number;
  recall: number | null;
  precision: number | null;
  falseNotAffectedRate: number | null;
  abstention: number | null;
}

export interface EdgeTypeScore {
  edgeType: EdgeType;
  verifiedCases: number;
  judgementCases: number;
  keyWillBreak: number;
  truePositives: number;
  falsePositives: number;
  falseNotAffected: number;
  checkThese: number;
  answered: number;
  unanswered: number;
  outOfScope: number;
  recall: number | null;
  precision: number | null;
  falseNotAffectedRate: number | null;
  abstention: number | null;
}

export interface ScoreReport {
  keyWrittenAt: string;
  cases: CaseScore[];
  verified: EdgeTypeScore[];
  judgement: EdgeTypeScore[];
  totals: {
    verifiedCases: number;
    judgementCases: number;
    verifiedWillBreak: number;
  };
}

function ratio(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  return numerator / denominator;
}

/** True when the file sits inside one of the case's scope prefixes. */
export function inScope(keyCase: AnswerKeyCase, file: string): boolean {
  const normalised = file.replace(/\\/g, '/').replace(/^\.\//, '');
  // A file the oracle could not read whole is out of scope however it is
  // prefixed: the key has no verdict for it, so it is scored neither way.
  if (keyCase.scope.exclude?.some((entry) => entry.file.replace(/\\/g, '/') === normalised)) return false;
  return keyCase.scope.include.some((prefix) => {
    const clean = prefix.replace(/\\/g, '/').replace(/\/$/, '');
    // "." is the whole repository.
    if (clean === '.' || clean === '') return true;
    return normalised === clean || normalised.startsWith(`${clean}/`);
  });
}

export function scoreCase(keyCase: AnswerKeyCase, candidate: CandidateCase | undefined): CaseScore {
  const keyWillBreak = new Set(
    keyCase.expected.filter((e) => e.verdict === 'will_break').map((e) => e.file)
  );
  const answers = new Map<string, Verdict>();
  let outOfScope = 0;
  for (const answer of candidate?.answers ?? []) {
    if (!inScope(keyCase, answer.file)) {
      outOfScope += 1;
      continue;
    }
    // First answer for a file wins; a duplicate is a bug in the candidate, and
    // the validator refuses it before we get here.
    if (!answers.has(answer.file)) answers.set(answer.file, answer.verdict);
  }

  let truePositives = 0;
  let falsePositives = 0;
  let missedWillBreak = 0;
  let falseNotAffected = 0;
  let checkThese = 0;
  let unanswered = 0;

  for (const [file, verdict] of answers) {
    if (verdict === 'will_break') {
      if (keyWillBreak.has(file)) truePositives += 1;
      else falsePositives += 1;
    } else if (verdict === 'check_these') {
      checkThese += 1;
    }
    if (verdict === 'not_affected' && keyWillBreak.has(file)) falseNotAffected += 1;
  }
  for (const file of keyWillBreak) {
    if (!answers.has(file)) {
      unanswered += 1;
      missedWillBreak += 1;
    }
  }

  const answered = answers.size;
  const named = truePositives + falsePositives;
  return {
    id: keyCase.id,
    repo: keyCase.repo,
    edgeType: keyCase.edge_type,
    verified: keyCase.oracle.kind === 'oracle',
    keyWillBreak: keyWillBreak.size,
    answered,
    unanswered,
    truePositives,
    falsePositives,
    missedWillBreak,
    falseNotAffected,
    checkThese,
    outOfScope,
    recall: ratio(truePositives, keyWillBreak.size),
    precision: ratio(truePositives, named),
    falseNotAffectedRate: ratio(falseNotAffected, keyWillBreak.size),
    abstention: ratio(checkThese, answered),
  };
}

function emptyEdgeScore(edgeType: EdgeType): EdgeTypeScore {
  return {
    edgeType,
    verifiedCases: 0,
    judgementCases: 0,
    keyWillBreak: 0,
    truePositives: 0,
    falsePositives: 0,
    falseNotAffected: 0,
    checkThese: 0,
    answered: 0,
    unanswered: 0,
    outOfScope: 0,
    recall: null,
    precision: null,
    falseNotAffectedRate: null,
    abstention: null,
  };
}

function addToEdge(score: EdgeTypeScore, c: CaseScore): void {
  if (c.verified) score.verifiedCases += 1;
  else score.judgementCases += 1;
  score.keyWillBreak += c.keyWillBreak;
  score.truePositives += c.truePositives;
  score.falsePositives += c.falsePositives;
  score.falseNotAffected += c.falseNotAffected;
  score.checkThese += c.checkThese;
  score.answered += c.answered;
  score.unanswered += c.unanswered;
  score.outOfScope += c.outOfScope;
}

function finishEdge(score: EdgeTypeScore): EdgeTypeScore {
  const named = score.truePositives + score.falsePositives;
  return {
    ...score,
    recall: ratio(score.truePositives, score.keyWillBreak),
    precision: ratio(score.truePositives, named),
    falseNotAffectedRate: ratio(score.falseNotAffected, score.keyWillBreak),
    abstention: ratio(score.checkThese, score.answered),
  };
}

export function scoreKey(key: AnswerKey, answers: CandidateAnswers): ScoreReport {
  const byId = new Map(answers.cases.map((c) => [c.id, c]));
  const cases = key.cases.map((c) => scoreCase(c, byId.get(c.id)));
  const verified = new Map<EdgeType, EdgeTypeScore>(
    EDGE_TYPES.map((t) => [t, emptyEdgeScore(t)])
  );
  const judgement = new Map<EdgeType, EdgeTypeScore>(
    EDGE_TYPES.map((t) => [t, emptyEdgeScore(t)])
  );
  for (const c of cases) {
    const bucket = c.verified ? verified : judgement;
    const existing = bucket.get(c.edgeType);
    if (existing) addToEdge(existing, c);
  }
  return {
    keyWrittenAt: key.written_at,
    cases,
    verified: [...verified.values()].map(finishEdge),
    judgement: [...judgement.values()].map(finishEdge),
    totals: {
      verifiedCases: cases.filter((c) => c.verified).length,
      judgementCases: cases.filter((c) => !c.verified).length,
      verifiedWillBreak: cases
        .filter((c) => c.verified)
        .reduce((sum, c) => sum + c.keyWillBreak, 0),
    },
  };
}
