# Decisions

What faultgraph decided, when, and why. A record, not a pitch: each entry says what was
decided, what it rules out, and what it rests on. Numbers carry the date they were measured
and where the raw data is, because a number without either is an opinion.

Newest first.

## 19 December 2026: the advisory brief, not the blocking gate

faultgraph tells a coding agent what a change touches, labelled honestly, plus the test command
to run. It is output the agent reads, never a gate: nothing in the brief fails a build, blocks a
merge, or stops a commit, and nothing in it claims to prove what will break. A line means "this
site still depends on something your edit changed", which is a reason to look.

The label comes from what the edit did to the module's public surface, not from how many sites
the graph found:

- **BREAKS**: a removed or renamed export, a default-to-named flip, or an increased arity.
- **MAYBE**: any other code change.
- **Silence**: a comment-only change emits nothing at all.

There is no fourth label and the two above are not softened. This is the part that was measured,
and it is why the brief is honest enough to ship: the rules raised no false BREAKS at all on the
edits that broke nothing, while the same findings labelled BREAKS by default raised them on more
than four in ten.

What this rules out, for now: no merge gate, no CI check that fails on a finding, no "proven
safe" claim, and no published accuracy number presented as one figure.

**How it ships.** `faultgraph brief <dir> --base <ref>` in the CLI and `code_change_brief` over
MCP. The brief always exits 0; the only non-zero codes mean the command could not run at all
(usage, not a git repository, unknown ref). `check` keeps its own exit codes (0 nothing proven,
1 a proven break, 6 could not prove either way) and is unchanged by this: the gate-shaped command
still exists, it is simply not what the product is being sold as.

## 19 December 2026: the blocking check is roadmap, and promised to nobody

A check that can stop a merge needs accuracy this tool does not have yet. The measured version
catches about two in three real breakages, which is fine for a hint and not fine for a gate. The
blocking check stays on the roadmap and is not promised to any user, in any copy, on any date.

## Licence: MIT, credited to Dev

MIT, copyright Dev Jaiswal. The package is published under his name, commits carry his identity,
and no other contributor is credited on the product. The hackathon original it grew out of stays
where it is, with its team's credit intact.

## What the numbers are, and what they are not

Measured 17–18 December 2026. Nothing below involved a model: every figure is about what the
static engines resolve and what the brief itself contains.

- **Sample.** 361 edits across 34 public repositories, 164 of which broke at least one test.
  155 further repositories were dropped with a recorded reason.
- **Detection.** The merged brief named a failing test file on 106 of 164 real breakages: 64.6%,
  95% confidence interval 57.1–71.5. Single engines were lower: 56.1% (92/164) for the call
  graph, 37.8% (62/164) for the reference resolver.
- **False alarms.** On the 81 edits that broke nothing, the label rules above produced zero
  BREAKS findings. Labelling every finding BREAKS, as the engines' raw output invites, produced
  them on 35 of 81 (43.2%). This is the number the whole direction rests on.
- **What lands in MAYBE.** 12 of 164 real breakages (7.3%) were labelled MAYBE rather than
  BREAKS, all of them behavioural edits. A benchmark built from export removals cannot estimate
  how common behavioural breakage is in real work.
- **Cost.** Median 164 tokens for the structured brief, 199 with the verify line, against a
  median 3,426 tokens for the grep output it replaces: about 21 times cheaper.
- **The verify line.** Built from the merged test list and executed on clean and broken trees, it
  was trustworthy (fails when broken, passes when clean) on 11 of 14 hand-built breaking edits;
  2 were too slow to be useful and 1 was absent.
- **Precision.** 23.9% of the files the brief named were themselves failing test files; the rest
  were call sites. Roughly four in five named files are somewhere to look, not somewhere that
  failed.

**The caveat that matters more than the headline.** Detection is not one number. It swung from
0 of 18 in one repository to 12 of 13 in another: the two zeroes are repositories whose tests
import the package entry point rather than the module that changed, where no source-graph engine
can name the failing test file. So this must be measured on the reader's own code, and must never
be published as a single figure.

**Where the raw data is.** The 17–18 December runs are archived as
`change-impact-bench-2026-12-18.tar.gz`: the label rules, the brief builder, the ablation harness,
the scaled rows and the per-edit table. That archive is not in this repository yet. Until it is,
treat this page as the record of those numbers and the harness in `eval/` as the ruler.

**The harness in the repo is the source of truth for behaviour.** `eval/` holds the answer key and
the scoring harness (`npm run eval`). When a number on this page disagrees with a run of it, the
run wins and this page is wrong.

## Still open

Listed so nobody mistakes them for settled.

- **The name.** "faultgraph" is crowded and "froe" is the alternative under test; the site is on a
  free Vercel subdomain while that is unresolved.
- **A launch date.** None is live. The December dates were pushed out to build this properly and
  have not been reinstated.
- **Labels for non-export findings.** The rules above were measured on export-surface edits. A
  removed env key, an unpublished package subpath, a dropped Prisma field and a dropped SQL column
  are reported as MAYBE today, with the reason stated in the brief, because no rule was measured
  for them. Whether any of them should ever be BREAKS is an open question, not an oversight.
- **Whether the brief should also replace the hook's note**, or sit beside it. Today they are
  separate surfaces with separate vocabularies.
- **Pricing and distribution.** The site shows a free tier only. The hosted scanner's shared scan
  cap is still a risk for any public launch.
