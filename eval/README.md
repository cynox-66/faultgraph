# The answer key and the harness

Stage one of the build plan is a ruler, not a feature: a fixed set of real
changes in real repositories, each with the correct blast radius established
before any of the code that answers the question exists, plus a harness that
scores a candidate answer against it.

This directory holds three things.

- `answer-key/` — the key. One JSON file per repository, in `answer-key/1`
  format, written 2026-12-16.
- `oracles/` — the scripts that produced the verified answers. They do not read
  faultgraph's graph. They ask a compiler or a database.
- `logs/` — the raw output of every oracle run the key cites, so a reader can
  check an answer without re-running anything.
- `candidates/` — how a candidate answer is produced. `faultgraph-reach.mjs`
  turns the tool's own CLI output into a candidate answer, which is how the
  baseline in `results/` was measured.
- `results/` — a measurement, with the exact answers file it was measured from.

## Run it

```bash
npm run build

# check the key itself: format, ids, scope notes, oracle logs present
node dist/src/eval/cli.js validate eval/answer-key

# list the cases and what each one expects
node dist/src/eval/cli.js cases eval/answer-key --edge raw_sql

# write an empty candidate answer covering every case
node dist/src/eval/cli.js template eval/answer-key /tmp/answers.json

# score a candidate answer, four numbers per edge type
node dist/src/eval/cli.js score eval/answer-key /tmp/answers.json --cases
node dist/src/eval/cli.js score eval/answer-key /tmp/answers.json --markdown /tmp/score.md
```

`npm run verify` runs the harness's tests, including a check that the committed
key still validates and that every oracle log it cites exists. The key cannot
rot silently.

## What the four numbers mean

Per edge type, over verified cases only:

| number | definition |
| --- | --- |
| recall | of the files that really break, how many the answer named |
| precision | of the files the answer named as breaking, how many really break |
| false not-affected rate | of the files that really break, how many the answer called `not_affected` |
| abstention rate | how often the answer said `check_these`, over the files it named |

A file the answer never mentions is counted as `unanswered`, not as
`not_affected`. Saying nothing is a miss; saying `not_affected` about a file
that breaks is a wrong claim, and it is the one an agent acts on.

## The two rules the format enforces

**Every case says how its answer was established.** `oracle` means a route that
does not read faultgraph: TypeScript's own resolver, a real Postgres, or a
repository's own validation. `judgement` means a person read the code. Only
oracle cases enter the verified table; judgement cases are scored the same way
and printed beside it, never inside it. An oracle case must record the command
that produced it and the log it wrote, and the key does not validate without
them.

**Every case says what it covers.** `scope.include` lists the path prefixes the
oracle could see. An answer about a file outside that scope is counted as
`out_of_scope` and scored neither way: the key was blind there, so charging the
answer with a false positive would measure the key's blindness instead of the
answer.

`scope.exclude` names files inside those prefixes that the oracle could not read
whole, each with the error it hit. A database oracle is the case that needs it:
if Postgres could not resolve a statement in a file before the change, the file
cannot be called unaffected, and it is scored neither way rather than counted as
a false positive. The list is produced from the oracle's own log by
`eval/oracles/sql-key-from-log.mjs`, not typed by hand.

**Every case states the premises the change rests on.** `premise` is a list of
`{check, result}`: the assumption without which the change means nothing, and
what checking it showed. A field rename assumes the field is not pinned to a
different column by `@map`; a file move assumes the project's own resolver
follows the new path. Neither is visible in the verdicts, and both would make a
whole case silently wrong, so the format asks for them instead of leaving them to
whoever remembers. `documenso-schema-01` is the case that taught this: its schema
has no `@map` anywhere, which is why the rename really is a column rename, and
nobody had written that down.

## Reproducing a verified answer

```bash
# imports: which files stop resolving when a file moves
node eval/oracles/ts-module-resolve.mjs \
  --repo-root /checkouts/immich --tsconfig server/tsconfig.json \
  --include server --move server/src/utils/misc.ts:server/src/utils/misc.renamed.ts \
  --out /tmp/misc.json

# Python imports: which files stop importing when a module moves
python3 eval/oracles/py_import_resolve.py \
  --repo-root /checkouts/flask \
  --move src/flask/helpers.py:src/flask/helpers2.py --include src \
  --out /tmp/helpers.json

# raw SQL: which query files stop resolving when a column is renamed
node eval/oracles/sql-query-probe.mjs \
  --repo-root /checkouts/immich \
  --schema-from server/src/schema/migrations --queries server/src/queries \
  --psql "$(command -v psql)" --host /tmp/pgdata \
  --change 'ALTER TABLE "asset" RENAME COLUMN "deletedAt" TO "deletedAt_v2"' \
  --out /tmp/deletedat.json
```

All of them print what they scanned and what they could not resolve, so a
disagreement shows up as a diff rather than an argument.

## Scoring a reader against the Python cases

The Python half of the key has three cases (flask, fastapi, poetry), each a
module moving inside its own tree. The candidate answer comes from faultgraph's
own import scan, which reads every `import` and `from ... import` statement and
resolves the module name against the files in the checkout:

```bash
npm run build
node eval/candidates/faultgraph-python.mjs --key eval/answer-key/python.json \
  --repo flask=/checkouts/flask --repo fastapi=/checkouts/fastapi \
  --repo poetry=/checkouts/poetry --out /tmp/python-answers.json
```

The env and config readers are scored the same way, from the key scan
(`node dist/src/code/cli.js keys <dir> --out keys.json`). Two shapes are worth
knowing about because they were each worth a file: a module named inside a test
mock (`vi.mock("@acme/ui/styles")`) breaks when that subpath leaves the exports
map, exactly as an import does, and `const { A: renamed } = env` reads `A` just
as `env.A` does.

What the Python scan does not do, and therefore never claims: an import built from a
string at runtime (`importlib`, `__import__`), and a module that a distribution
installs rather than the tree provides. A file it never mentions is left
unanswered, never `not_affected`.

The oracle is Python's own import machinery, so these cases are the static
resolution metric: they establish which imports stop resolving, not which code
breaks at runtime. A file the oracle cannot read whole is excluded from the
score rather than counted either way, and a file outside the oracle's `--include`
scope is reported as excluded when a candidate answers it.

## The blind spot this key keeps finding

Three times now a name has reached a statement or a type without being written
where a reader would look for it: a Prisma select attributed to its model by
`satisfies Prisma.ModelSelect` rather than by a client call, an env read
attributed by a destructuring pattern rather than by `env.KEY`, and immich's
table renames built as `{ oldName, newName }` pairs and interpolated into
`ALTER TABLE` inside a loop. In each case a text reader sees nothing while an
executed oracle sees the truth, and in each case the answer was to read the
declaration the name comes from rather than to widen a pattern.

The raw SQL reader takes a `--migrations` directory for the same reason: a bare
column reference over a multi-table `FROM` list belongs to the one table in that
block that declares it, and only the migrations say which tables declare what.
It abstains when two tables declare the column, and when the map does not know
the column at all.

## What this key does not cover yet

Written down here because a reader should not have to discover it:

- Two of the five edge types, `env` and `schema`, have no oracle in this
  environment and are judgement only. `config` too. The reason is in each
  case's `oracle.note`, and the short version is that both need a full install
  and typecheck of a 340k to 1.4M-line repository, which this sandbox cannot
  run (1 CPU, 2 GB, Node 22; the repositories now require Node 24 to 26).
- The raw SQL cases are all immich, because immich is the only one of the five
  with standalone `.sql` query files whose schema can be rebuilt from the
  repo's own migrations. Supabase was tried and is documented in
  `docs/14-answer-key.md`; its migration chain is append-only, so a column
  change in it breaks no later migration.
- No case covers a change that only breaks at runtime, such as a worker reading
  an env key. The plan lists that as an open question and this key does not
  settle it.
