import type { EdgeTypeScore, ScoreReport } from './score.js';

/** Numbers are printed as percentages to one decimal, or as "-" when nothing was measured. */
export function pct(v: number | null): string {
  if (v === null) return '-';
  return `${(v * 100).toFixed(1)}%`;
}

function pad(s: string, width: number): string {
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function padStart(s: string, width: number): string {
  return s.length >= width ? s : ' '.repeat(width - s.length) + s;
}

const HEADERS = [
  'edge type',
  'cases',
  'breaks',
  'recall',
  'precision',
  'false NA',
  'abstain',
  'unanswered',
  'excluded',
];

function rowFor(label: string, rows: EdgeTypeScore[]): string {
  // One line per edge type; a line is a row of the published table.
  return rows
    .filter((r) => r.verifiedCases + r.judgementCases > 0)
    .map((r) =>
      [
        pad(r.edgeType, 10),
        padStart(String(r.verifiedCases), 5),
        padStart(String(r.keyWillBreak), 6),
        padStart(pct(r.recall), 7),
        padStart(pct(r.precision), 9),
        padStart(pct(r.falseNotAffectedRate), 8),
        padStart(pct(r.abstention), 7),
        padStart(String(r.unanswered), 10),
        padStart(String(r.outOfScope), 8),
      ].join(' ')
    )
    .join('\n')
    .replace(/^/, `${pad(label, 0)}`);
}

/**
 * How much of the key a route that does not read faultgraph could settle.
 *
 * The launch rule is a share of the headline cases independently verified, with
 * at least three per edge type, so the share and the per-edge count are printed
 * together: a high share carried by one edge type is not the same claim.
 */
export function verifiedShare(report: ScoreReport): string {
  const total = report.totals.verifiedCases + report.totals.judgementCases;
  const share = total === 0 ? '-' : pct(report.totals.verifiedCases / total);
  // One entry per edge type, not one per table: an edge type with some verified
  // and some judgement cases appears in both lists.
  const byEdge = new Map<string, { verified: number; total: number }>();
  for (const row of [...report.verified, ...report.judgement]) {
    const entry = byEdge.get(row.edgeType) ?? { verified: 0, total: 0 };
    entry.verified += row.verifiedCases;
    entry.total += row.verifiedCases + row.judgementCases;
    byEdge.set(row.edgeType, entry);
  }
  const perEdge = [...byEdge.entries()]
    .filter(([, v]) => v.total > 0)
    .map(([edge, v]) => `${edge} ${v.verified}/${v.total}`)
    .join(', ');
  return `verified share: ${report.totals.verifiedCases} of ${total} cases (${share}); per edge type: ${perEdge}`;
}

export function formatScoreTable(report: ScoreReport): string {
  const header = [
    pad(HEADERS[0] ?? '', 10),
    padStart(HEADERS[1] ?? '', 5),
    padStart(HEADERS[2] ?? '', 6),
    padStart(HEADERS[3] ?? '', 7),
    padStart(HEADERS[4] ?? '', 9),
    padStart(HEADERS[5] ?? '', 8),
    padStart(HEADERS[6] ?? '', 7),
    padStart(HEADERS[7] ?? '', 10),
    padStart(HEADERS[8] ?? '', 8),
  ].join(' ');
  const lines: string[] = [];
  lines.push(`key written ${report.keyWrittenAt}`);
  lines.push(
    `cases: ${report.totals.verifiedCases} verified, ${report.totals.judgementCases} judgement, ${report.totals.verifiedWillBreak} will_break files in the verified set`
  );
  lines.push('');
  lines.push(verifiedShare(report));
  lines.push('');
  lines.push('VERIFIED (oracle-backed cases only; this is the publishable number)');
  lines.push(header);
  lines.push(rowFor('', report.verified) || '  (no verified cases)');
  lines.push('');
  lines.push('JUDGEMENT (hand-written cases; reported beside the score, never in it)');
  lines.push(header);
  lines.push(rowFor('', report.judgement) || '  (no judgement cases)');
  return lines.join('\n');
}

export function formatCaseLines(report: ScoreReport): string {
  return report.cases
    .map((c) => {
      const flag = c.verified ? 'oracle   ' : 'judgement';
      return [
        flag,
        pad(c.id, 22),
        pad(c.edgeType, 8),
        `key=${c.keyWillBreak}`,
        `tp=${c.truePositives}`,
        `fp=${c.falsePositives}`,
        `fna=${c.falseNotAffected}`,
        `unanswered=${c.unanswered}`,
        `recall=${pct(c.recall)}`,
        `precision=${pct(c.precision)}`,
        `excluded=${c.outOfScope}`,
      ].join(' ');
    })
    .join('\n');
}

export function formatMarkdown(report: ScoreReport): string {
  const table = (rows: EdgeTypeScore[], countField: 'verifiedCases' | 'judgementCases'): string => {
    const active = rows.filter((r) => r.verifiedCases + r.judgementCases > 0);
    if (active.length === 0) return '_No cases._';
    const head =
      '| edge type | cases | will_break files | recall | precision | false not-affected | abstention | unanswered | excluded |\n' +
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |';
    const body = active
      .map(
        (r) =>
          `| ${r.edgeType} | ${r[countField]} | ${r.keyWillBreak} | ${pct(r.recall)} | ${pct(r.precision)} | ${pct(
            r.falseNotAffectedRate
          )} | ${pct(r.abstention)} | ${r.unanswered} | ${r.outOfScope} |`
      )
      .join('\n');
    return `${head}\n${body}`;
  };
  return [
    `Key written ${report.keyWrittenAt}. ${report.totals.verifiedCases} verified cases, ${report.totals.judgementCases} judgement cases.`,
    '',
    verifiedShare(report),
    '',
    '`excluded` counts answers about files the oracle could not resolve whole, scored neither way. It is the figure to watch: past a small fraction of the answers, an exclusion has stopped being a scoping decision.',
    '',
    '### Verified',
    '',
    table(report.verified, 'verifiedCases'),
    '',
    '### Judgement (not counted in the score)',
    '',
    table(report.judgement, 'judgementCases'),
    '',
    'A `-` cell means nothing was measured there. It is not a zero.',
  ].join('\n');
}
