import fs from 'node:fs';
import path from 'node:path';

/**
 * The database edge, as far as a static read can take it.
 *
 * A column is not read by an import. It is read by a statement that names it,
 * in a `.sql` file or in a string inside application code. This module answers
 * one question: given a change to a column, which files carry a statement that
 * reads it.
 *
 * Attribution is done on a parse tree from the real Postgres parser
 * (`pgsql-parser`, MIT, libpg_query behind WASM), not on matching text. The
 * parser is loaded lazily and only when a SQL scan is asked for, so a normal
 * scan or an MCP call never carries it.
 *
 * Where the parse fails, the statement is reported as `unparsed` and its file
 * is a Check these, never a silent pass: a query the parser could not read is
 * not evidence that nothing reads the column.
 */

export interface SqlColumnRef {
  /** Qualifier as written, lower-cased, or null when the reference is bare. */
  qualifier: string | null;
  column: string;
}

export interface SqlStatement {
  /** Repository-relative path, forward slashes. */
  file: string;
  /** 1-based line where the statement starts. */
  line: number;
  text: string;
  parsed: boolean;
  /** Alias or table name -> the table it binds, lower-cased. */
  bindings: Record<string, string>;
  /** Distinct tables the statement names, lower-cased. */
  tables: string[];
  refs: SqlColumnRef[];
  /** Why the parse failed, when it did. */
  error: string | null;
}

export interface SqlScan {
  statements: SqlStatement[];
  files: number;
  parsed: number;
  unparsed: number;
  /** Parse coverage over the statements found. */
  coverage: number | null;
  skipped: string[];
  limits: string[];
}

export interface ColumnReaders {
  files: { file: string; statements: number; first_line: number }[];
  /** Files whose only mention of the column is in a statement that would not parse. */
  ambiguous: { file: string; line: number }[];
  silent: number;
}

const SQL_FILE = /\.sql$/i;
const SOURCE_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'coverage', '.git', 'out', 'vendor', '__pycache__']);

/** SQL string literals inside application code. */
const SQL_STRING = /(?:sql|raw|query|execute)\s*[`(]\s*`([\s\S]*?)`|`(\s*(?:select|insert|update|delete|with)\b[\s\S]*?)`|["'](\s*(?:select|insert|update|delete|with)\b[^"']*)["']/gi;

const STATEMENT_START = /^(select|insert|update|delete|with|create|alter|drop|comment|grant|do|begin|set)\b/i;

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function walk(root: string, out: { sql: string[]; source: string[]; skipped: string[] }): void {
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
      if (SQL_FILE.test(entry.name)) out.sql.push(abs);
      else if (SOURCE_EXT.has(path.extname(entry.name))) out.source.push(abs);
    }
  }
}

/**
 * Split a `.sql` file into statements.
 *
 * A generated query file separates statements with a `-- Name` line, but a
 * statement can also carry its own comment, and a `--` inside one must not
 * hide the statement from the parser. A line only starts a new statement when
 * it is a top-level comment AND the next non-comment line begins a statement;
 * comments inside a statement are stripped from its text instead.
 */
export function splitSqlFile(text: string): { line: number; text: string }[] {
  const lines = text.split('\n');
  const chunks: { line: number; text: string }[] = [];
  let current: string[] = [];
  let startLine = 1;
  let sawBody = false;

  const flush = () => {
    const body = current.join('\n').trim();
    if (body) chunks.push({ line: startLine, text: body });
    current = [];
    sawBody = false;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const isComment = /^\s*--/.test(line);
    if (isComment) {
      if (!sawBody) {
        // A comment before any statement body is a header: start counting here.
        startLine = i + 2;
        continue;
      }
      // A comment after a body: a new statement starts only if a statement
      // keyword follows the comment block.
      let j = i + 1;
      while (j < lines.length && /^\s*--/.test(lines[j] ?? '')) j += 1;
      const next = (lines[j] ?? '').trim();
      if (next === '' || STATEMENT_START.test(next)) {
        flush();
        startLine = j + 1;
      }
      continue;
    }
    if (line.trim() === '' && !sawBody) {
      startLine = i + 2;
      continue;
    }
    if (line.trim() !== '') sawBody = true;
    current.push(line);
  }
  flush();
  return chunks;
}

/**
 * A generated query file can hold several statements in one block with no
 * semicolons between them: a transaction is written `begin` / `delete ...` /
 * `commit` on consecutive lines. The parser reads one statement at a time, so
 * the block has to be cut again.
 *
 * Cutting on clause keywords alone does not work, because the same file puts
 * `set`, `where` and `values` at column 0 as well. So the cut is chosen by
 * asking the parser: of the ways to split the block at column-0 keyword lines,
 * take the one with the fewest pieces where every piece parses. A fragment
 * does not parse, so a wrong cut cannot pass.
 *
 * This runs only after the whole block has failed, and it reports nothing
 * unless every piece parses. A block it cannot settle stays unparsed, which is
 * already a Check these, and never becomes a silent pass.
 */
const STATEMENT_LINE =
  /^(select|insert|update|delete|with|begin|commit|rollback|set|show|create|alter|drop|truncate|grant|comment|explain|analyze|vacuum|refresh|copy|do|call|values|table|notify|listen|prepare|execute|lock|savepoint|release|start|end)\b/i;

export async function splitCompoundStatement(
  text: string,
  parse: (sql: string) => Promise<unknown>
): Promise<{ offset: number; text: string }[] | null> {
  const lines = text.split('\n');
  const cuts: number[] = [0];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^[A-Za-z]/.test(line) && STATEMENT_LINE.test(line)) cuts.push(i);
  }
  if (cuts.length === 1) return null;
  cuts.push(lines.length);

  const memo = new Map<string, boolean>();
  const segment = async (from: number, to: number): Promise<string | null> => {
    const body = lines.slice(cuts[from], cuts[to]).join('\n').trim();
    if (body === '') return null;
    let ok = memo.get(body);
    if (ok === undefined) {
      try {
        await parse(body);
        ok = true;
      } catch {
        ok = false;
      }
      memo.set(body, ok);
    }
    return ok ? body : null;
  };

  const count = cuts.length;
  const dist: number[] = new Array(count).fill(Number.POSITIVE_INFINITY);
  const prev: number[] = new Array(count).fill(-1);
  dist[0] = 0;
  for (let to = 1; to < count; to += 1) {
    for (let from = 0; from < to; from += 1) {
      const d = dist[from];
      if (d === undefined || d === Number.POSITIVE_INFINITY || d + 1 >= (dist[to] ?? Number.POSITIVE_INFINITY)) continue;
      if ((await segment(from, to)) === null) continue;
      dist[to] = d + 1;
      prev[to] = from;
    }
  }
  const pieces = dist[count - 1];
  if (pieces === undefined || !Number.isFinite(pieces) || pieces < 2) return null;

  const parts: { offset: number; text: string }[] = [];
  for (let to = count - 1; to > 0; to = prev[to] ?? 0) {
    const from = prev[to] ?? 0;
    const body = await segment(from, to);
    if (body === null) return null;
    parts.push({ offset: cuts[from] ?? 0, text: body });
  }
  parts.reverse();
  return parts;
}

interface Node {
  [key: string]: unknown;
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Walk a libpg_query tree, collecting table bindings and column references. */
function collect(tree: unknown): { bindings: Record<string, string>; refs: SqlColumnRef[] } {
  const bindings: Record<string, string> = {};
  const refs: SqlColumnRef[] = [];

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isNode(value)) return;

    const rangeVar = value.RangeVar;
    if (isNode(rangeVar)) {
      const relname = typeof rangeVar.relname === 'string' ? rangeVar.relname.toLowerCase() : null;
      const schemaname = typeof rangeVar.schemaname === 'string' ? rangeVar.schemaname.toLowerCase() : null;
      // The parser flattens a message with one field, so the alias arrives as
      // either `{ aliasname }` or `{ Alias: { aliasname } }`.
      const aliasNode = rangeVar.alias;
      const aliasRaw = isNode(aliasNode)
        ? isNode(aliasNode.Alias)
          ? aliasNode.Alias.aliasname
          : aliasNode.aliasname
        : null;
      const aliasName = typeof aliasRaw === 'string' ? aliasRaw.toLowerCase() : null;
      const table = relname;
      if (table) {
        bindings[table] = table;
        if (schemaname) bindings[`${schemaname}.${table}`] = table;
        if (aliasName) bindings[aliasName] = table;
      }
    }

    const columnRef = value.ColumnRef;
    if (isNode(columnRef) && Array.isArray(columnRef.fields)) {
      const parts: string[] = [];
      for (const field of columnRef.fields) {
        if (!isNode(field)) continue;
        const str = field.String;
        const name = isNode(str) ? (typeof str.sval === 'string' ? str.sval : str.str) : null;
        if (typeof name === 'string') parts.push(name);
        else if (isNode(field.A_Star)) parts.push('*');
      }
      if (parts.length === 0) return;
      const column = parts[parts.length - 1];
      if (column === undefined || column === '*') return;
      const qualifier = parts.length > 1 ? (parts[parts.length - 2] ?? '').toLowerCase() : null;
      refs.push({ qualifier, column });
    }

    for (const key of Object.keys(value)) {
      if (key === 'RangeVar' || key === 'ColumnRef') continue;
      visit(value[key]);
    }
  };

  /**
   * A column written by a statement is not a `ColumnRef`: `UPDATE t SET c = ...`
   * and `INSERT INTO t (c, ...)` name the column in a `ResTarget`, so a rename
   * breaks them the same way it breaks a read. They are collected here, bound to
   * the table the statement writes to.
   */
  const collectAssignments = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) collectAssignments(item);
      return;
    }
    if (!isNode(value)) return;
    for (const key of ['UpdateStmt', 'InsertStmt']) {
      const stmt = value[key];
      if (!isNode(stmt)) continue;
      const relation = stmt.relation;
      const relname = isNode(relation) && typeof relation.relname === 'string' ? relation.relname.toLowerCase() : null;
      const aliasNode = isNode(relation) ? relation.alias : null;
      const aliasRaw = isNode(aliasNode)
        ? isNode(aliasNode.Alias)
          ? aliasNode.Alias.aliasname
          : aliasNode.aliasname
        : null;
      const qualifier = typeof aliasRaw === 'string' ? aliasRaw.toLowerCase() : relname;
      if (qualifier === null) continue;
      // The relation of an UPDATE or INSERT is not a `RangeVar` node in the
      // tree, so it is bound here as well as in `visit`.
      if (relname !== null) {
        bindings[relname] = relname;
        if (typeof aliasRaw === 'string') bindings[qualifier] = relname;
      }
      for (const list of [stmt.targetList, stmt.cols]) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (!isNode(item) || !isNode(item.ResTarget)) continue;
          const name = item.ResTarget.name;
          if (typeof name === 'string') refs.push({ qualifier, column: name });
        }
      }
    }
    for (const key of Object.keys(value)) collectAssignments(value[key]);
  };

  visit(tree);
  collectAssignments(tree);
  return { bindings, refs };
}

type Parser = (sql: string) => Promise<unknown>;
let parserPromise: Promise<Parser> | null = null;

/** Load the parser on first use, so nothing else pays for it. */
async function getParser(): Promise<Parser> {
  if (parserPromise === null) {
    parserPromise = import('pgsql-parser').then((mod) => {
      const candidate = (mod as { parse?: Parser; default?: { parse?: Parser } }).parse ?? (mod as { default?: { parse?: Parser } }).default?.parse;
      if (typeof candidate !== 'function') throw new Error('pgsql-parser did not export parse()');
      return candidate;
    });
  }
  return parserPromise;
}

export async function scanSql(root: string): Promise<SqlScan> {
  const realRoot = path.resolve(root);
  const found = { sql: [] as string[], source: [] as string[], skipped: [] as string[] };
  walk(realRoot, found);
  const parse = await getParser();

  const statements: SqlStatement[] = [];
  const record = async (file: string, line: number, text: string): Promise<void> => {
    const tree = await parse(text);
    const { bindings, refs } = collect(tree);
    const tables = [...new Set(Object.values(bindings))].sort();
    statements.push({ file, line, text, parsed: true, bindings, tables, refs, error: null });
  };

  const analyse = async (file: string, line: number, text: string): Promise<void> => {
    try {
      await record(file, line, text);
      return;
    } catch (err) {
      const parts = await splitCompoundStatement(text, parse);
      if (parts !== null) {
        for (const part of parts) await record(file, line + part.offset, part.text);
        return;
      }
      statements.push({
        file,
        line,
        text,
        parsed: false,
        bindings: {},
        tables: [],
        refs: [],
        error: err instanceof Error ? err.message.split('\n')[0] ?? err.message : String(err),
      });
    }
  };

  for (const abs of found.sql) {
    const rel = toPosix(path.relative(realRoot, abs));
    let text: string;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      found.skipped.push(rel);
      continue;
    }
    for (const chunk of splitSqlFile(text)) await analyse(rel, chunk.line, chunk.text);
  }

  for (const abs of found.source) {
    const rel = toPosix(path.relative(realRoot, abs));
    let text: string;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      found.skipped.push(rel);
      continue;
    }
    SQL_STRING.lastIndex = 0;
    for (;;) {
      const m = SQL_STRING.exec(text);
      if (m === null) break;
      const body = m[1] ?? m[2] ?? m[3];
      if (!body || !/\b(select|insert|update|delete)\b/i.test(body)) continue;
      const before = text.slice(0, m.index).split('\n').length;
      await analyse(rel, before, body);
    }
  }

  const parsed = statements.filter((s) => s.parsed).length;
  return {
    statements,
    files: found.sql.length + found.source.length,
    parsed,
    unparsed: statements.length - parsed,
    coverage: statements.length === 0 ? null : parsed / statements.length,
    skipped: found.skipped.sort(),
    limits: [
      'A statement assembled from several strings at runtime is not reconstructed; it appears only if one piece parses on its own.',
      'A column read through an ORM builder (Prisma, Kysely, Drizzle) is not a SQL string and is not seen here.',
      'A statement the parser could not read is reported as unparsed and its file is Check these, never Not affected.',
    ],
  };
}

/** Which files read a column, given the table it belongs to. */
export function readersOfColumn(scan: SqlScan, table: string, column: string, columnMap?: ColumnMap): ColumnReaders {
  const wanted = table.toLowerCase();
  // The column map is lower-cased, so a caller that names a column from it
  // passes "ownerid" while the statement says "ownerId". SQL identifiers are
  // case-insensitive unless quoted, so the comparison is too.
  const wantedColumn = column.toLowerCase();
  const byFile = new Map<string, { statements: number; first_line: number }>();
  const ambiguous: { file: string; line: number }[] = [];
  let silent = 0;

  for (const st of scan.statements) {
    if (!st.parsed) {
      if (new RegExp(`(^|[^.\\w])"?${column}"?($|[^.\\w])`).test(st.text)) {
        ambiguous.push({ file: st.file, line: st.line });
      }
      continue;
    }
    const qualifiedHit = st.refs.some(
      (r) => r.column.toLowerCase() === wantedColumn && r.qualifier !== null && st.bindings[r.qualifier] === wanted
    );
    const singleTable = st.tables.length === 1 && st.tables[0] === wanted;
    const bareHit = st.refs.some((r) => r.column.toLowerCase() === wantedColumn && r.qualifier === null) && singleTable;
    if (qualifiedHit || bareHit) {
      const existing = byFile.get(st.file);
      if (existing) existing.statements += 1;
      else byFile.set(st.file, { statements: 1, first_line: st.line });
      continue;
    }
    // The column is named without a table in a statement that names several.
    // With the migrations in hand the statement is decided the way the database
    // decides it: the column belongs to the one table in the block that has it.
    // If two tables have it, or the map does not know the column, the answer is
    // Check these rather than a guess.
    if (st.refs.some((r) => r.column.toLowerCase() === wantedColumn && r.qualifier === null) && st.tables.length > 1) {
      const sole = columnMap === undefined ? null : soleTableFor(columnMap, st.tables, column);
      if (sole !== null && sole === wanted) {
        const existing = byFile.get(st.file);
        if (existing) existing.statements += 1;
        else byFile.set(st.file, { statements: 1, first_line: st.line });
        continue;
      }
      ambiguous.push({ file: st.file, line: st.line });
      continue;
    }
    if (st.tables.includes(wanted)) silent += 1;
  }

  return {
    files: [...byFile.entries()]
      .map(([file, info]) => ({ file, statements: info.statements, first_line: info.first_line }))
      .sort((a, b) => a.file.localeCompare(b.file)),
    ambiguous: ambiguous.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    silent,
  };
}

/**
 * Which tables declare which columns, read from the migrations.
 *
 * A bare column reference (`"ownerId" in ($2)`) is attributed by the database,
 * not by the text: Postgres resolves it against the tables in its own query
 * block. To answer the same question without a server, the scan needs to know
 * which of those tables has the column, and the migrations are where that is
 * written down.
 *
 * Only the statements that change the shape of a table are read: CREATE TABLE,
 * ADD COLUMN, DROP COLUMN and RENAME COLUMN. A column this map has not seen is
 * not a column that does not exist - it is one the map cannot speak for, and
 * the caller treats it that way.
 */
export interface ColumnMap {
  /** lower-case column -> lower-case tables that declare it */
  column: Map<string, Set<string>>;
  tables: number;
  files: number;
  limits: string[];
}

const MIGRATION_EXT = new Set(['.sql', '.ts', '.js', '.mjs', '.cjs']);

function normalise(name: string): string {
  return name.replace(/"/g, '').trim().toLowerCase();
}

/** The parenthesised body of a CREATE TABLE, with nested parens kept whole. */
function balancedBody(text: string, openIndex: number): string | null {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, i);
    }
  }
  return null;
}

export function readColumnMap(migrationsDir: string): ColumnMap {
  const column = new Map<string, Set<string>>();
  const limits: string[] = [];
  const renames: string[] = [];
  const files: string[] = [];
  const stack = [path.resolve(migrationsDir)];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (!MIGRATION_EXT.has(path.extname(entry.name))) continue;
      files.push(abs);
    }
  }
  files.sort();
  const add = (table: string, col: string): void => {
    const key = col.toLowerCase();
    const set = column.get(key) ?? new Set<string>();
    set.add(table.toLowerCase());
    column.set(key, set);
  };
  const remove = (table: string, col: string): void => {
    const key = col.toLowerCase();
    const holders = column.get(key);
    if (holders === undefined) return;
    holders.delete(table.toLowerCase());
    // A column no table declares any more is not in the map at all, so a bare
    // reference to it abstains rather than matching an empty set.
    if (holders.size === 0) column.delete(key);
  };

  for (const file of files) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const createTable = /create\s+table\s+(?:if\s+not\s+exists\s+)?("[^"]+"|[\w.]+)\s*\(/gi;
    for (;;) {
      const m = createTable.exec(text);
      if (m === null) break;
      const table = normalise(m[1] ?? '');
      const body = balancedBody(text, m.index + m[0].length - 1);
      if (body === null || table === '') continue;
      // A CREATE TABLE body is comma-separated at the top level: one line may
      // hold the whole table, and a nested paren (a numeric(10,2), a check)
      // must not be mistaken for the next column.
      const parts: string[] = [];
      let depth = 0;
      let current = '';
      for (const ch of body) {
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        if (ch === ',' && depth === 0) {
          parts.push(current);
          current = '';
          continue;
        }
        current += ch;
      }
      parts.push(current);
      for (const rawLine of parts) {
        const line = rawLine.trim();
        // A constraint line names no column of its own.
        if (/^(constraint|primary\s+key|unique|foreign\s+key|check|exclude)\b/i.test(line)) continue;
        const col = /^("[^"]+"|[\w$]+)/.exec(line)?.[1];
        if (col === undefined) continue;
        add(table, normalise(col));
      }
    }
    const alterAdd = /alter\s+table\s+(?:only\s+)?("[^"]+"|[\w.]+)\s+add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?("[^"]+"|[\w$]+)/gi;
    for (;;) {
      const m = alterAdd.exec(text);
      if (m === null) break;
      add(normalise(m[1] ?? ''), normalise(m[2] ?? ''));
    }
    const alterDrop = /alter\s+table\s+(?:only\s+)?("[^"]+"|[\w.]+)\s+drop\s+(?:column\s+)?(?:if\s+exists\s+)?("[^"]+"|[\w$]+)/gi;
    for (;;) {
      const m = alterDrop.exec(text);
      if (m === null) break;
      remove(normalise(m[1] ?? ''), normalise(m[2] ?? ''));
    }
    // A table can be renamed after it is created, and the queries follow the new
    // name: every column of the old name belongs to the new one.
    const tableRename = /alter\s+table\s+(?:only\s+)?("[^"]+"|[\w.]+)\s+rename\s+to\s+("[^"]+"|[\w.]+)/gi;
    for (;;) {
      const m = tableRename.exec(text);
      if (m === null) break;
      const from = normalise(m[1] ?? '');
      const to = normalise(m[2] ?? '');
      for (const holders of column.values()) {
        if (holders.delete(from)) holders.add(to);
      }
    }
    // A rename can also be a value in a data structure, interpolated into the
    // statement inside a loop: immich's StandardizeNames builds an array of
    // { oldName, newName } pairs and never writes the table names into its SQL.
    // The pairs are read as they are written, which is the only place the text
    // holds the two names side by side.
    const renamePairs = /\{[^{}]*?oldName\s*:\s*["']([^"']+)["'][^{}]*?newName\s*:\s*["']([^"']+)["'][^{}]*?\}|\{[^{}]*?newName\s*:\s*["']([^"']+)["'][^{}]*?oldName\s*:\s*["']([^"']+)["'][^{}]*?\}/g;
    for (;;) {
      const m = renamePairs.exec(text);
      if (m === null) break;
      const from = normalise(m[1] ?? m[4] ?? '');
      const to = normalise(m[2] ?? m[3] ?? '');
      if (from === '' || to === '') continue;
      for (const holders of column.values()) {
        if (holders.delete(from)) holders.add(to);
      }
      renames.push(`${from} -> ${to}`);
    }
    const alterRename = /alter\s+table\s+(?:only\s+)?("[^"]+"|[\w.]+)\s+rename\s+(?:column\s+)?("[^"]+"|[\w$]+)\s+to\s+("[^"]+"|[\w$]+)/gi;
    for (;;) {
      const m = alterRename.exec(text);
      if (m === null) break;
      const table = normalise(m[1] ?? '');
      remove(table, normalise(m[2] ?? ''));
      add(table, normalise(m[3] ?? ''));
    }
  }

  limits.push('A column added by a migration this scan cannot parse is missing from the map, so a bare reference to it stays Check these rather than being attributed.');
  limits.push('A view or a table created outside the migrations directory is not in the map.');
  limits.push(`A table renamed through a name the migration computes rather than writes (a loop, a template, a query) is not followed; ${renames.length} rename(s) were read as written.`);
  limits.push('A name that exists only as a value in a data structure and is interpolated into a statement later is the third blind spot this key has found: a text reader cannot see it while an executed oracle can.');
  return { column, tables: new Set([...column.values()].flatMap((s) => [...s])).size, files: files.length, limits };
}

/** The one table in the statement that declares the column, when exactly one does. */
export function soleTableFor(columnMap: ColumnMap, tables: readonly string[], column: string): string | null {
  const holders = columnMap.column.get(column.toLowerCase());
  if (holders === undefined) return null;
  const hits = tables.filter((t) => holders.has(t.toLowerCase()));
  return hits.length === 1 ? (hits[0] ?? null) : null;
}
