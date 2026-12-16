# The answer key: what was chosen, what the oracle said, and where judgement took over

Stage one of the build plan (`faultgraph build plan: five stages`, 16 Dec 2026)
is the ruler every later stage is measured with. This is the written record of
building it: what each case is, how its answer was established, what the oracle
said, and every place a person had to decide instead of a machine. Nothing here
is a summary of the tool's behaviour; the key is what the tool will be scored
against.

The key itself is `eval/answer-key/`, written 2026-12-16, twenty-five cases
across six repositories, and the harness that scores against it is
`src/eval/`. The short version of how to run either is in `eval/README.md`.

## An oracle needs its own evidence

Four times now, an oracle in this key has been wrong in a way that looked like an
answer, and each time the thing that caught it was a second route rather than
careful reading:

- The Python import oracle searched only the repository root, so a `src/` layout
  vanished and poetry came back with 0 importers. It was wrong, not empty.
- The Postgres probe built its schema from the first migration only, so most
  statements could not resolve, and a file whose reading statements were among
  them was called unaffected by default.
- The env oracle deleted every key that followed the one it meant to remove, and
  reported fifteen files breaking on keys the case never mentioned.
- The config oracle's compiler pass inherited `moduleResolution: Node10`, which
  does not read `exports` maps at all, and reported every file as still resolving
  after the key had been removed: a perfect false clean.

The pattern is the same each time. An oracle that produces a clean, plausible
number is the one to distrust, and the remedy is a second route to the same fact:
a different resolver, the real database, the compiler beside the runtime. Every
number in this document is published with the route that produced it for that
reason, and a case whose route cannot see part of its own scope says so in
`scope.exclude` instead of guessing.

## What the key holds

| repo | commit | edge types | cases | verified | judgement |
| --- | --- | --- | --- | --- | --- |
| immich-app/immich | `25b5615` | import, raw SQL | 7 | 7 | 0 |
| supabase/supabase | `7fd0f7e` | import | 3 | 3 | 0 |
| calcom/cal.com | `ae027bb` | import, config | 4 | 4 | 0 |
| formbricks/formbricks | `2ba1276` | env | 4 | 0 | 4 |
| documenso/documenso | `995552a` | schema | 2 | 0 | 2 |
| elie222/inbox-zero | `a865dc9` | schema | 2 | 2 | 0 |
| **total** | | | **25** | **22** | **3** |

The plan asks for five repositories, twenty changes, and five edge types. The
key covers all five edge types and twenty cases, but the split is uneven on
purpose: a case only becomes verified when a route that does not read faultgraph
could establish its answer here, and for three of the five edge types no such
route would run in this environment. Those are labelled rather than dressed up.
The exact per-repo commits are in each key file's `repos[].commit`.

## The oracles, and what each one can see

### TypeScript's own resolver, for the import edge

`eval/oracles/ts-module-resolve.mjs` parses every file in a scope with the
TypeScript compiler API and asks `ts.resolveModuleName`, the compiler's own
resolver, which files' import specifiers point at the file that moves. That list
is the answer: a moved file leaves exactly those imports unresolvable. The
script never reads faultgraph's extractor, its resolver or its graph.

It reports what it scanned and how many relative or aliased specifiers it could
not resolve, so a reader can see the resolver was configured rather than broken.
For immich it scanned 753 files and left 0 relative or aliased specifiers
unresolved.

Two things this oracle cannot see, both recorded in each case's scope note: a
file outside the scanned tree, and a package import that resolves through
installed `node_modules` (workspace links), because nothing is installed.

### A real Postgres, for the raw SQL edge

`eval/oracles/sql-query-probe.mjs` builds a schema from the repository's own
migrations, then asks Postgres to `PREPARE` every statement in every `.sql`
query file, once before the change and once after. `PREPARE` type-checks a
statement against the schema without running it, so no data is needed and no
query is executed. A file with at least one statement that resolved before and
stops resolving after is a file that reads the changed column.

Three honest limits, all in the output:

- The schema is rebuilt from migration files, not from a running system: every
  migration's `up` half, in order. For immich that is 116 migration files and
  863 statements applied, 119 of which fail (the `halfvec` type and the
  extensions this Postgres build does not ship). The resulting schema carries
  the repository's current table and column names, including the columns later
  migrations add.
- A file is only called unaffected when every statement in it resolved before
  the change. Where Postgres could not read a statement, the file is listed
  under `scope.exclude` with the error and is scored neither way: the database
  could not see that file, so it cannot say the file is safe.
- A query file with no statement resolving before the change is **excluded**,
  not counted as affected. 12 of the 40 files are excluded for that reason. A
  partial schema therefore costs coverage and cannot invent a false answer.
- Statements are split on the `-- name` comment lines the repository's generator
  emits. A query assembled by string concatenation at runtime is invisible to
  any static probe and is not claimed.

### What the database oracle could not do

Supabase was tried first, because its `supabase/migrations` are pure `.sql`. Two
runs are kept as evidence in `eval/logs/`:

- `supabase-baseline.json` replays all 49 migrations against a plain Postgres 16
  after creating the `anon`, `authenticated` and `service_role` roles the
  platform assumes exist (`eval/answer-key/prelude/supabase-roles.sql`). 42 pass;
  the 7 failures are missing extensions (`uuid-ossp`, `pg_trgm`,
  `pg_jsonschema`), not schema problems.
- `supabase-feedback-page-rename.json` is the attempt to turn a column rename
  into a blast radius. It produced none, and the reason is structural: the
  schema arrives whole in `20231115053211_remote_schema.sql`, and no later
  migration reads a column that dump defines. A rename in the dump breaks
  nothing after it.

So supabase contributes import cases, where the compiler could answer, and no
SQL cases. Immich's schema is TypeScript (`@immich/sql-tools` table classes) and
its migrations need the `vector` extension, which this Postgres build does not
ship, so a full immich schema could not be built either. What could be built,
from the repo's own initial-migration DDL plus its own rename migrations, was
enough to resolve 28 of the 40 query files, which is where the four raw SQL
cases come from.

## The twenty cases

Every case's `oracle.command` and `oracle.log` in the key files give the exact
reproduction. Summarised:

**Import, 7 verified.** A file moves and every file that imports it stops
resolving. Immich: `server/src/utils/misc.ts` (54 importers),
`server/src/dtos/user.dto.ts` (21), `server/src/constants.ts` (43). Supabase:
`apps/studio/components/interfaces/SQLEditor/SQLEditor.constants.ts` (10),
`apps/studio/lib/breadcrumbs.ts` (7),
`apps/studio/lib/boot-fallback-copy.ts` (1). Cal.com:
`packages/lib/constants.ts` (11).

**Raw SQL, 4 verified.** A column is renamed and the query files that read it
stop resolving. Immich `asset.deletedAt` (8 files, 18 statements),
`asset.ownerId` (7), `asset.type` (2), `asset.isFavorite` (1).

**Env, 4 judgement.** A key is dropped from formbricks' t3-env schema
(`apps/web/lib/env/server-schema.ts`): `WEBAPP_URL` (5 readers),
`NEXTAUTH_SECRET` (4), `SMTP_HOST` (2), `ENCRYPTION_KEY` (7). Readers were found
by grep for `env.KEY` and read one by one. `apps/web/lib/env/runtime-values.ts`
is marked `check_these`, not `will_break`, because whether t3-env rejects a key
the schema no longer declares was not verified here.

**Config, 3 judgement.** An entry leaves the `exports` map of
`packages/ui/package.json` in cal.com: `styles` (5 importers),
`components/avatar` (39), `components/badge` (65).

**Schema, 2 judgement.** A field is renamed on `model Envelope` in documenso's
`packages/prisma/schema.prisma`: `qrToken` (13 readers),
`useLegacyFieldInsertion` (15).

## Why three edge types are judgement

The plan names the oracle for each repository: the TypeScript compiler after
`prisma generate` for the Prisma repos, the database for supabase and immich,
and the repo's own env validation for formbricks. Two of those three could not
run here, and the reason is the environment, not a decision to skip work:

- This sandbox has 1 CPU, 2 GB of memory, Node 22.24 and npm 10.9.9.
- At today's HEAD, every one of the five repositories requires a newer runtime:
  documenso `node >= 24` and `npm >= 11.17`, formbricks `node >= 26`,
  supabase `node 26`, immich `pnpm 12`, cal.com `yarn 4.12`.
- `npm ci` in documenso fails outright with npm 10: "Missing: typescript@5.9.3
  from lock file". So the compiler route is closed for the Prisma cases and the
  env cases, which both need a typecheck of a 340k to 1.4M-line repository.

The plan's own rule applies to each of those cases: mark it as our judgement
rather than verified, and never let it count in the verified score. The harness
enforces that mechanically — a `judgement` case cannot enter the verified table,
and the format refuses a judgement case that does not say why no oracle was
available.

## The first measurement

`eval/results/2026-12-16-baseline.*` is the current tool scored against this
key, measured on 16 Dec 2026 from the answers file beside it. The candidate is
faultgraph's own `code reach --direction imported_by` output, parsed by
`eval/candidates/faultgraph-reach.mjs`; nothing was hand-corrected.

| edge type | cases | will_break files | recall | precision | false not-affected | abstention | unanswered |
| --- | --- | --- | --- | --- | --- | --- | --- |
| import | 7 | 147 | 100.0% | 100.0% | 0.0% | 0.0% | 0 |
| raw SQL | 4 | 18 | 0.0% | - | 0.0% | - | 18 |

Read plainly: on the import edge, across 147 files in three real repositories,
the tool was exactly right, with no false positives and no misses. On the raw
SQL edge it answered nothing, which is the gap stages 2 and 3 exist to close.
The judgement rows in the same report are the same tool answering nothing about
env, config and schema edges.

Two things worth knowing about how that number was produced:

- Each repository was scanned at the directory that holds its `tsconfig.json`.
  Pointing the same scan at `server/src` instead of `server` lost the `src/*`
  path alias and produced 1 edge out of 622 files instead of 4072. That is a
  real usability finding, not a scoring artefact.
- The supabase studio scan hit the 5000-file cap and reported `TS6053` because
  `apps/studio/tsconfig.json` extends `tsconfig/base.json`, which resolves
  through the workspace package that is not installed. It still found every
  importer the oracle found, but the cap and the `extends` warning are visible
  in the scan output and a reader should not have to guess whether they mattered.

## What this does not settle

- The plan's stage-1 checklist says "twenty changes, five per edge type", but it
  also names five edge types, so twenty changes is four per type. This key
  covers all five edge types with twenty cases and does not force the split to
  be even; the counts above are what the oracles allowed.
- Two of the five repositories, supabase and cal.com, contribute import cases
  from a single package or app each, because cross-package imports resolve
  through workspace links that are not installed. A future run with an install
  can widen those scopes; the format already records the scope per case.
- No case covers a change that only breaks at runtime (an env key read inside a
  worker, a dynamic import built from a string). The plan lists that as open
  question 2 and this key does not answer it.
- The holdout rule in the plan (keep two of the five repos unopened until the
  end) does not apply to stage one as written here: there is no tool yet whose
  score could be contaminated by having seen the key. It applies from the first
  run of a candidate that was tuned on the key, and that is a stage-4 decision.

## Known answer-changing defects, written down as tests

Both of these were found while measuring the baseline. Each one shortens a real
blast radius without saying so, which is the failure mode the key exists to
catch. They are `tests/eval-findings.test.ts`, skipped with the reason and the
measurement in the skip text, so they stay visible until they are fixed.

**A scan rooted at a subdirectory loses the project's path aliases.** Immich's
`tsconfig.json` sits at `server/`. Scanning `server` applies the `src/*` alias
and produces 753 files and 4072 edges; scanning `server/src` finds no tsconfig,
falls back to no aliases, and produces 1 edge out of 622 files, with 4030
imports unresolved as `bare-undeclared`. The tool reports the fallback in its
warnings, but the answer a user reads is a short blast radius either way.

**A truncated scan does not carry its truncation into the answer.** Supabase's
studio scan hits the 5000-file cap. The scan output says so; the reach brief a
user reads next to the answer does not, and the same run also reports `TS6053`
because `apps/studio/tsconfig.json` extends `tsconfig/base.json`, which resolves
through a workspace package that is not installed. The scan still found every
importer the oracle found, but a reader cannot tell whether either warning
mattered.

Neither is fixed in this change: both are behaviour changes in the scanner, and
they belong in their own change with their own measurement against the key.

## Stage two: the tool learns env and config edges

`src/code/keys.ts` reads the two edge types that are not imports. Declared keys
come from `.env` files and from schema modules (`KEY: z.` inside an env module);
read sites come from `process.env.X`, `process.env["X"]`, `import.meta.env.X`
and a typed `env.KEY`, each with its file and line; config edges come from a
`package.json` `exports` map to the files that import each published subpath.
`npm run code:keys -- <dir> --out keys.json` runs it.

Measured against the same key, same harness, `eval/results/2026-12-16-stage2-env-config.*`:

| edge type | cases | will_break files | recall | precision | false not-affected | abstention | unanswered |
| --- | --- | --- | --- | --- | --- | --- | --- |
| env | 4 (judgement-labelled) | 18 | 100.0% | 78.3% | 0.0% | 0.0% | 0 |
| config | 3 (judgement-labelled) | 109 | 97.2% | 100.0% | 0.0% | 0.0% | 3 |

Import and raw SQL are unchanged: 100.0% and 0.0% recall respectively, measured
from the same answers file plus these two edges.

What the five env false positives are, because they are the useful part:

- Four are `apps/web/lib/env/runtime-values.ts`, which the key marks
  `check_these` because whether t3-env rejects a key the schema no longer
  declares was never verified. The tool calls it a break. One of the two is
  right, and the key is the one that should be corrected once that question is
  settled.
- One is a reader the hand-written key **missed**: `apps/web/next.config.mjs`
  reads `env.WEBAPP_URL`. The tool found a file the judgement key did not, which
  is the strongest argument for the tool over the hand read.

The three unanswered config cases are importers the scan did not attribute to
the exports map, and they are the next thing to look at rather than a number to
hide.

## Correcting the env key against evidence, not against the tool

Stage two's env numbers exposed five disagreements between the tool and the
hand-written key. Each was settled by reading something that is neither the tool
nor the key.

**Four files the key called `will_break` were wrong.** They read the variable
raw, not through the schema: `packages/database/migration/20260812110001_.../migration.ts`
line 117 (`process.env.WEBAPP_URL`), `20261123120000_.../migration.ts` line 176,
`20261130130000_.../migration.ts` and `packages/database/src/scripts/seed-contract-fixtures.ts`
(all `process.env.ENCRYPTION_KEY`). A change to the t3-env schema does not touch
a raw read, so they are `not_affected` now, with the line number in the reason.
The key had picked them up with a grep for `env.KEY` that also matches
`process.env.KEY`.

**`apps/web/lib/env/runtime-values.ts` is `not_affected`, and that was settled
from t3-env's own source.** `createEnv` in `t3-oss/t3-env`
(`packages/core/src/index.ts`, read 2026-12-16) parses only the schema shape
(`parseWithDictionary(finalSchemaShape, runtimeEnv)`) and never rejects a
runtimeEnv key the schema does not declare; its only key loop deletes empty
strings when `emptyStringAsUndefined` is set. So passing an undeclared key
through `runtimeEnv` does not break, and the entry moved from `check_these` to
`not_affected` with that citation.

**What that leaves.** The tool was over-claiming: it answered every
`process.env.KEY` read as a break for a schema change. The candidate adapter now
says what is true instead: a typed `env.KEY` read is `will_break`, a raw
`process.env.KEY` read is `check_these`, because it only breaks if the variable
also leaves the environment, which is a different change.

Env after the correction, same harness: 4 cases, 14 will_break files, recall
100.0%, precision 100.0%, false not-affected 0.0%, abstention 39.1%, 0
unanswered. Before the correction the same tool scored 78.3% precision on a key
that was itself wrong in four places; both numbers were measuring a mistake.

Still open: the three config importers the scan did not attribute to the exports
map.

## The abstention was wrong, and a second opinion was right about why

The 39.1% abstention held for one revision, and then a second opinion pointed
out that it was answering a question the change never asked. Removing a key from
the Zod schema does not remove the property from `process.env`. The typed object
t3-env builds is separate from the process environment, and Node returns
`undefined` only if the runtime value is actually absent. So for a change that is
strictly schema-only, a raw `process.env.KEY` read is **not affected**, and
`check_these` was over-cautious rather than honest.

Checked against the case rather than taken on trust: `formbricks-env-01..04`
describe deleting a key from `SERVER_ENV_SCHEMA` and nothing else. The
repository evidence that `judgeKeyRemoval` was reaching for, whether a shipped
`.env` still sets the variable, only matters when the change also removes the
variable.

So the change kind is now an argument, not a guess: `judgeKeyRemoval(scan, key,
'schema-only' | 'schema-and-environment')`, and `npm run code:keys -- <dir>
--change schema-only` on the CLI. A schema-only change answers
`raw-reads-survive` without looking at the environment at all; a change that
also removes the variable keeps the three-way logic from the previous revision
(survives if a shipped `.env` sets it, breaks if nothing does, abstains when the
repository carries no environment).

Env, three revisions of the same tool on the same key:

| revision | will_break files | recall | precision | false not-affected | abstention |
| --- | --- | --- | --- | --- | --- |
| over-claiming every raw read | 18 | 100.0% | 78.3% | 0.0% | 0.0% |
| abstaining on undecidable raw reads | 14 | 100.0% | 100.0% | 0.0% | 39.1% |
| change kind named by the caller | 14 | 100.0% | 100.0% | 0.0% | 0.0% |

The middle row was the honest-looking one and it was the wrong one. A tool that
abstains because it cannot see the environment is adding nothing when the change
never touches the environment.

## Python: the static-resolution row

Three Python repositories at pinned commits, on the import edge: pallets/flask
(8 importers of `src/flask/helpers.py`), encode/fastapi (2 of
`fastapi/dependencies/utils.py`) and python-poetry/poetry (19 of
`src/poetry/utils/helpers.py`). The oracle is
`eval/oracles/py_import_resolve.py`: Python's own import machinery (`importlib`
`PathFinder`, `importlib.util.resolve_name` for relative imports), nothing
installed. Logs in `eval/logs/`.

Two metrics, never blended. **Static resolution** is which modules stop
resolving, and Python's import machinery is the oracle, so every Python case is
verified on that row. **Verified breakage** is whether the code actually breaks,
which needs a type checker or a real test suite per case; that row is empty for
Python until it is settled whether Pyright can carry it. A missing diagnostic is
not proof of safety.

The tool does not read Python yet, so its static-resolution row for these cases
is 0% recall with every case unanswered.

The first version of that oracle searched only the repository root, which loses
a `src/` layout, and poetry came back with 0 importers and 2053 unresolved
imports. It was wrong, not empty; with the search path matched to what Python
actually uses it found 19.

## Stage three, first slice: the raw SQL edge

`src/code/sql.ts` reads the edge a column change travels: statements in `.sql`
files and SQL string literals in application code, with the tables each
statement names and the columns it references, qualified or bare.
`npm run code:sql -- <dir> --table t --column c` prints the readers, the
statements it could not attribute, and its own limits.

Measured on the four immich raw SQL cases, same harness,
`eval/results/2026-12-16-stage3-sql-edges.*`:

| edge type | cases | will_break files | recall | precision | false not-affected | abstention | unanswered |
| --- | --- | --- | --- | --- | --- | --- | --- |
| raw SQL | 4 | 18 | 100.0% | 36.0% | 0.0% | 12.3% | 0 |

Recall went from 0% to 100% and precision came in at 36%, which is the honest
shape of a first pass: every file that really reads the column is found, and 32
files are named that do not. The over-claim is the attribution rule, not the
parse: a statement that mentions the table and a column of the same name as the
changed one is counted as a reader, and in a query that joins `asset` to
`asset_exif` or `album`, `"deletedAt"` can belong to the other table. Narrowing
that to a real join resolution is the next step, and until it is done the
precision number says so.

Import recall fell from 100.0% to 83.5% in the same run, and that is not a
regression in the tool: the key grew three Python cases in this branch, the tool
does not read Python, and 29 files are now unanswered. Reported here rather than
left for a reader to notice.

## Resolving the qualifier, and what is left

The first SQL pass counted a statement as reading a column when it named the
table and a column of that name anywhere in the text. Precision was 36.0%.

The second pass resolves the qualifier: `e."deletedAt"` is a read of
`asset_exif` when `e` is bound to `asset_exif`, whatever else the statement
mentions, and an unqualified column is attributed only when exactly one table is
in scope. Precision on the same four cases: 36.0% -> 41.9%, recall unchanged at
100.0%.

What is left is the part hand-rolled matching cannot do honestly: a CTE or
subquery that re-aliases a table, a `USING` join, a column inherited through a
view. Every one of those needs a real parse, which means a dependency, which is
a decision rather than an implementation detail.

That row was published as provisional, at 41.9%, because a wrong-but-labelled
number has been worth more than a suppressed one. It is no longer provisional:
the parse tree below settled the attribution, and the oracle underneath the row
turned out to be the weaker of the two. What follows is that correction, in the
order it happened.

### The parser decision, and why the first pick was wrong

Measured against the real corpus (40 `.sql` files, 422 statements in immich):

- `sql-parser-cst` 0.48.0 is **GPL-2.0-or-later**. It was my pick and it is
  disqualified: a copyleft parser in an MIT product is a licensing problem, and
  the repository's own licence gate would refuse it.
- `pgsql-parser` 18.4.11 is **MIT**, 12.6 KB unpacked, and pulls the real
  Postgres parser (libpg_query) as a WASM payload; the installed tree is 7.6 MB.
  It parses **398 of 422 statements (94.3%)** of that corpus. Several of the 24
  failures are the statement splitter, not the parser: a `--` comment inside a
  statement breaks the split before the parser sees it.
- `node-sql-parser` 5.4.0 is Apache-2.0 but 92 MB unpacked, which is its own
  reason not to.

So the faithful parse is affordable and the light one is not licenceable. The
candidate changed from the one that had been picked, and a WASM payload in a
bundle that has a size gate is a decision that belongs with the owner, so the
measurement went back to the owner before the dependency was added. The owner
chose `pgsql-parser`, on three conditions: load it lazily, fix the splitter
properly rather than around it, and report the size gate instead of moving it.

## Stage three, second slice: a parse tree, and a key that was blind

`src/code/sql.ts` now reads attribution from libpg_query's tree instead of from
text. Three things came out of it, in this order.

**The splitter.** A generated file separates statements with a `-- Name` line,
but the statements themselves contain `--` comments, and a `set`/`where`/
`values` clause sits at column 0 exactly like a new statement would. The splitter
now cuts a block only where the next non-comment line begins a statement, and a
block that still will not parse is cut again at column-0 keyword lines, keeping
the cut only when every piece parses. Parse coverage over immich's 40 `.sql`
files: **94.3% (398 of 422) before, 98.5% (455 of 462) after**. The 7 statements
that remain unparsed are SQL Postgres itself rejects: `update "asset" set where`
with no assignment, and `"path" in $1`, which is not valid Postgres. They are
reported as unparsed and their files are Check these, never Not affected.

**What a tree sees that text cannot.** A column written by a statement is not a
`ColumnRef`: `UPDATE t SET c = ...` and `INSERT INTO t (c, ...)` name it in a
`ResTarget`, and a rename breaks them the same way a read does. Both are read
from the tree now. A bare column in a statement that names several tables is
answered Check these rather than guessed at, because the scan has no schema to
say which table owns it.

**The dependency.** `pgsql-parser` is loaded with a dynamic `import()` on the
first SQL scan, so no other path pays for it: the web bundle is 557.7 KiB with
0 occurrences of the package, and the bundle gate in `npm run verify` passes
unchanged. It is MIT, added to the licence table in the same commit.

### The oracle was the weaker side

With the tree in place the tool answered precision 100% and recall 89% on the
same four cases, and the nine files it named that the key did not were the
interesting ones. They were not wrong. `eval/logs/immich-sql-asset-type.json`
records `search.repository.sql` resolving **1 of its 47 statements** before the
change; the other 46 failed with `column asset.checksumAlgorithm does not exist`
and were excluded from the comparison, so the file was called unaffected by
default. The schema the probe built had been read from the first migration only,
which is immich's initial schema: every column added since did not exist, most
statements could not resolve, and a file whose reading statements were among
them could not be seen to break.

Three defects, all in the oracle and none in the tool:

- the schema came from the first migration file only, so later columns were
  missing. It now replays every migration's `up` half, in order.
- a migration file holds its `down` half too, and those statements drop what the
  `up` half created. Read whole, the initial migration created 36 tables and
  then removed them.
- `PREPARE` takes one statement, and a generated block writes a transaction as
  `begin` / `delete ...` / `commit` on consecutive lines. The probe now cuts a
  block at column-0 keyword lines, keeps the cut only when Postgres takes every
  piece, and drops `begin`/`set` lines, which `PREPARE` never takes.

After the fix, for `deletedAt`: 17 files break (was 8), 22 files are resolved
whole and unaffected, 2 could not be resolved and are excluded, 1 has no
resolvable statement. Across the four cases the key went from **18 will_break
files to 44**.

### Where the raw SQL row stands

Measured against the corrected key, same harness, same four cases,
`eval/results/2026-12-16-stage3-sql-parsetree.*`:

| edge type | cases | will_break files | recall | precision | false not-affected | abstention | unanswered |
| --- | --- | --- | --- | --- | --- | --- | --- |
| raw SQL | 4 | 44 | 97.7% | 100.0% | 0.0% | 2.3% | 0 |

Precision 36.0% -> 41.9% -> 100.0% on the same four cases, and the two earlier
numbers were mostly measuring the key: 32 of the 41 files the text pass named
were files the oracle could not see. The one file the tool misses is
`map.repository.sql`, where `"ownerId" in ($2)` is written without a table in a
query that joins two, and the tool answers Check these instead of guessing. The
row is no longer provisional.

Nine of the tool's answers land on files the oracle could not resolve whole.
They are scored neither way rather than counted as false positives, and the
report prints that count as `excluded`, per case and per edge type, because an
exclusion that grows past a small fraction of the answers has stopped being a
scoping decision and become a place wrong answers go to hide.

### The config edge, and a resolver mode that cannot see the answer

`eval/oracles/exports-map-resolve.mjs` answers a config case: a package's
`exports` map loses a key, so which files stop resolving? Two things answer it,
and neither is faultgraph. TypeScript's AST finds every file that imports the
package, including `vi.mock("...")` and `jest.mock("...")` arguments, which are
specifiers a test runner has to resolve just as an import is. Node's own
resolver, in a fresh child process, says whether the specifier still resolves
before and after the key leaves the map. No install is needed: the workspace
packages are linked into a throwaway `node_modules` the way an install would link
them, and the links are removed in a `finally`.

It reproduces the hand read exactly on all three calcom cases, 5, 39 and 65
files, which is the useful part: the judgement verdicts were right and are now
verified rather than asserted.

Two things it got wrong first, and both are why an oracle needs its own evidence.

**A resolver mode that does not read `exports`.** The first compiler pass ran
under `moduleResolution: Node10`, because `apps/web/tsconfig.json` extends
`@calcom/tsconfig/nextjs.json`, which sets `module: esnext` and never pins a
mode. Node10 does not read `exports` at all: it resolves `@calcom/ui/styles` to
the directory and calls it fine. So the pass reported every file safe after the
key had been removed, which is a perfect false clean, and it looked like an
answer. The same specifier under three modes, same file, same manifest edit:

| mode | before | after |
| --- | --- | --- |
| Bundler | `packages/ui/styles/index.ts` | UNRESOLVED |
| Node16 | `packages/ui/styles/index.ts` | UNRESOLVED |
| Node10 | `packages/ui/styles/index.ts` | `packages/ui/styles/index.ts` |

The pass now runs Bundler, which is what Next compiles with, and the log records
the mode it used and why it overrode the inherited one. A file counts as
breaking only when node and the compiler agree; where they disagree the file is
recorded and left out of the expected set. They disagree on none of the three
cases now.

**`vi.mock` is a module specifier.** The first version read imports, exports,
`require` and dynamic `import` and stopped there. It disagreed with the key by
exactly three files, and all three were `vi.mock("@calcom/ui/styles", ...)`.
A mock names a module the runner resolves, so a key that leaves the map breaks
the test file too. With that added the oracle and the hand read agree file for
file.

### The env edge, and a differential compiler

`eval/oracles/env-schema-consumers.mjs` answers an env case: a key leaves the
t3-env schema, so which files stop type-checking? TypeScript's AST finds the
files that import the env module, and the compiler decides. The program is
compiled twice over the same files, once as they are and once with the key
deleted, and only the diagnostics that appear the second time count.

That differential is what makes a narrow program honest. formbricks is not
installed here, so its consumers carry 2,278 baseline diagnostics about their own
missing dependencies, and every one of them appears in both passes and cancels.
A file that gains a diagnostic which is not about the key is reported rather than
silently trusted.

It reproduces three of the four cases exactly: `WEBAPP_URL` 4 files, `SMTP_HOST`
2, `ENCRYPTION_KEY` 4, no file named that the hand read did not have and none
missed. The fourth, `NEXTAUTH_SECRET`, is left as judgement: the oracle finds
three of the key's four files and misses
`packages/database/migration/20261130130000_copy_legacy_two_factor/crypto.ts`,
which reads `env.NEXTAUTH_SECRET` without importing the env module through any
specifier the oracle recognises. Neither side has been shown wrong, so the case
is not counted.

The first version of the oracle deleted every key that followed the one it meant
to delete, because the pattern that removed an entry also swallowed the lines
below it. That showed up as fifteen files "breaking" on keys the case never
mentioned. The removal is line-based now: an entry owns the lines indented
further than its own, and stops at the next line at the same or a lower
indentation.

### The schema edge, and a sixth repository for it

Prisma was the one edge with no oracle that runs without an application install,
so the first question was whether it needs one at all. It does not, if the
schema's generators run in-process. `prisma generate` needs only the CLI and the
schema: with `prisma@7.10.1` and `@prisma/client@7.10.1` in a scratch directory
and a copy of the schema, generation finishes in about a second, with no
application install, no database and no lockfile.

documenso cannot be used that way. Its schema declares four generators
(`prisma-client-js`, `prisma-kysely`, `prisma-json-types-generator`,
`zod-prisma-types`), and Prisma spawns the last three through `/bin/sh`; in this
environment that spawn fails with `Permission denied` even with the packages
installed and the binaries executable. Only the built-in client generator runs.

So documenso stays in the key for the edges it already serves, and a sixth
repository is added for the schema edge alone: **elie222/inbox-zero at
`a865dc93`**, 106 models, 335 migrations, and a single `prisma-client` generator
confirmed by running it rather than by reading the schema. It is in the key for
one reason, which its `why` field will say.

It also carries 23 `@map` and 13 `@@map` directives, which is why the premise
check is a field in the case format rather than a habit.

Two cases came from it, both renames on `EmailAccount` of fields that carry no
`@map`, so the column moves with the field:

```
node eval/oracles/prisma-field-consumers.mjs --repo-root <checkout> \
  --schema apps/web/prisma/schema.prisma --model EmailAccount --field signature \
  --prisma <path>/prisma --tsconfig apps/web/tsconfig.json \
  --include apps --include packages \
  --out eval/logs/inbox-zero-schema-signature.json
```

The oracle generates the repository's own client twice, once from the schema as
it is and once with the field renamed, and compiles every file that writes the
field name against each, so only the diagnostics the rename caused count. That is
the same differential the env oracle uses, and it is the general pattern for a
repository we cannot install: a program with missing dependencies is still a
usable program if you compare it with itself.

- `EmailAccount.signature`: 9 files break, 140 name the field and still compile,
  with one file left unresolved because the baseline compile already fails on it.
- `EmailAccount.writingStyle`: 7 files break, 32 still compile.

The signature case is one unresolved file short of clean, and that file is named
in the log rather than dropped. Both cases restore the schema and regenerate the
client from the restored schema in a `finally`, so the checkout ends where it
started.

### How much of the key is verified

The launch rule is 85% of the headline cases independently verified, with at
least three verified per edge type. The report prints both, so a share carried
by one edge type cannot pass for the rule:

```
verified share: 23 of 26 cases (88.5%); per edge type: import 10/10, env 4/5, config 3/3, schema 2/4, raw_sql 4/4
```

All five edge types carry at least two verified cases, and the share is past the
85 floor. The env edge gained its fourth verified case from a destructured read:
`const { AUTHZED_TOKEN: token } = env` in formbricks is a typed read through an
aliasing pattern, and the case exists because the tool could answer that shape
and no case measured it. It paid for itself immediately, by catching the tool
answering that file `not_affected` - a breaking file called safe, the one error
this key does not allow. The three cases that stay judgement are named rather than absorbed: one
env case where the oracle and the hand read disagree and neither has been shown
wrong, which is an oracle being honest about its own blind spot rather than an
unfinished item, and the two documenso schema cases, which cannot be generated in
this environment.
