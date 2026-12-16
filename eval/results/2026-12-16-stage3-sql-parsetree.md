Key written 2026-12-16. 14 verified cases, 9 judgement cases.

verified share: 14 of 23 cases (60.9%); per edge type: import 10/10, raw_sql 4/4, env 0/4, config 0/3, schema 0/2

`excluded` counts answers about files the oracle could not resolve whole, scored neither way. It is the figure to watch: past a small fraction of the answers, an exclusion has stopped being a scoping decision.

### Verified

| edge type | cases | will_break files | recall | precision | false not-affected | abstention | unanswered | excluded |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| import | 10 | 176 | 83.5% | 100.0% | 0.0% | 0.0% | 29 | 0 |
| raw_sql | 4 | 44 | 97.7% | 100.0% | 0.0% | 2.3% | 0 | 9 |

### Judgement (not counted in the score)

| edge type | cases | will_break files | recall | precision | false not-affected | abstention | unanswered | excluded |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| env | 4 | 14 | 100.0% | 100.0% | 0.0% | 0.0% | 0 | 0 |
| config | 3 | 109 | 97.2% | 100.0% | 0.0% | 0.0% | 3 | 0 |
| schema | 2 | 28 | 0.0% | - | 0.0% | - | 28 | 0 |

A `-` cell means nothing was measured there. It is not a zero.
