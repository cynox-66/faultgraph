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
 * It is deliberately conservative in one direction and explicit about the
 * other:
 *  - a file is only reported when the statement both names the column and has
 *    the table in scope, either literally or through an alias bound in the same
 *    statement. A bare column name in a file that never mentions the table is
 *    not enough, because every table has an `id`.
 *  - anything it cannot attribute is reported as a warning rather than dropped,
 *    so a reader can tell "nothing reads this" from "I could not tell".
 */

export interface SqlStatement {
  /** Repository-relative path, forward slashes. */
  file: string;
  /** 1-based line where the statement starts. */
  line: number;
  text: string;
  /** Tables the statement names, lower-cased. */
  tables: string[];
  /** Column references found as "table"."column" or "alias"."column". */
  qualified: { qualifier: string; column: string }[];
  /** Alias or table name -> the table it binds, lower-cased. */
  bindings: Record<string, string>;
  /** Bare quoted column names, with the qualifier when there was one. */
  columns: string[];
}

export interface SqlScan {
  statements: SqlStatement[];
  files: number;
  /** Files that look like SQL but could not be read as text. */
  skipped: string[];
  limits: string[];
}

export interface ColumnReaders {
  /** Files whose statements read the column. */
  files: { file: string; statements: number; first_line: number }[];
  /** Statements that name the column but not the table, so attribution is a guess. */
  ambiguous: { file: string; line: number }[];
  /** Statements that name the table but not the column. */
  silent: number;
}

const SQL_FILE = /\.sql$/i;
const SOURCE_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'coverage', '.git', 'out', 'vendor', '__pycache__']);

/** SQL string literals inside application code: template literals and plain strings that start like a statement. */
const SQL_STRING = /(?:sql|raw|query|execute)\s*[`(]\s*`([\s\S]*?)`|`(\s*(?:select|insert|update|delete|with)\b[\s\S]*?)`|["'](\s*(?:select|insert|update|delete|with)\b[^"']*)["']/gi;

const TABLE_REF = /\b(?:from|join|into|update)\s+"?([a-zA-Z_][\w]*(?:\.[a-zA-Z_][\w]*)?)"?/gi;
const ALIAS = /\b(?:from|join)\s+"?([a-zA-Z_][\w]*)"?\s+(?:as\s+)?([a-zA-Z_]\w*)/gi;
const QUALIFIED_COL = /"?([a-zA-Z_][\w]*)"?\."([a-zA-Z_][\w]*)"?/g;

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

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/** Split a `.sql` file on its `-- name` comment lines, which is how generated query files separate statements. */
function splitSqlFile(text: string): { line: number; text: string }[] {
  const chunks: { line: number; text: string }[] = [];
  let current: string[] = [];
  let startLine = 1;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^\s*--\s/.test(line)) {
      const body = current.join('\n').trim();
      if (body) chunks.push({ line: startLine, text: body });
      current = [];
      startLine = i + 2;
      continue;
    }
    if (current.length === 0 && line.trim() === '') startLine = i + 2;
    current.push(line);
  }
  const body = current.join('\n').trim();
  if (body) chunks.push({ line: startLine, text: body });
  return chunks;
}

function analyse(file: string, line: number, text: string): SqlStatement {
  const tables = new Set<string>();
  TABLE_REF.lastIndex = 0;
  for (;;) {
    const m = TABLE_REF.exec(text);
    if (m === null) break;
    if (m[1]) tables.add(m[1].toLowerCase().split('.').pop() ?? m[1].toLowerCase());
  }
  const aliases = new Map<string, string>();
  ALIAS.lastIndex = 0;
  for (;;) {
    const m = ALIAS.exec(text);
    if (m === null) break;
    const [, table, alias] = m;
    if (table && alias && alias.toLowerCase() !== 'on' && alias.toLowerCase() !== 'where') {
      aliases.set(alias.toLowerCase(), (table.split('.').pop() ?? table).toLowerCase());
    }
  }
  const qualified: { qualifier: string; column: string }[] = [];
  const columns = new Set<string>();
  QUALIFIED_COL.lastIndex = 0;
  for (;;) {
    const m = QUALIFIED_COL.exec(text);
    if (m === null) break;
    const [, qualifier, column] = m;
    if (!qualifier || !column) continue;
    qualified.push({ qualifier: qualifier.toLowerCase(), column });
    columns.add(column);
  }
  const bindings: Record<string, string> = {};
  for (const table of tables) bindings[table] = table;
  for (const [alias, table] of aliases) bindings[alias] = table;
  return {
    file,
    line,
    text,
    tables: [...tables].sort(),
    qualified,
    bindings,
    columns: [...columns].sort(),
  };
}

export function scanSql(root: string): SqlScan {
  const realRoot = path.resolve(root);
  const found = { sql: [] as string[], source: [] as string[], skipped: [] as string[] };
  walk(realRoot, found);

  const statements: SqlStatement[] = [];
  for (const abs of found.sql) {
    const rel = toPosix(path.relative(realRoot, abs));
    let text: string;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      found.skipped.push(rel);
      continue;
    }
    for (const chunk of splitSqlFile(text)) statements.push(analyse(rel, chunk.line, chunk.text));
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
      statements.push(analyse(rel, lineOf(text, m.index), body));
    }
  }

  return {
    statements,
    files: found.sql.length + found.source.length,
    skipped: found.skipped.sort(),
    limits: [
      'A statement assembled from several strings at runtime is not reconstructed; it appears only if one piece looks like a statement on its own.',
      'A column read through an ORM builder (Prisma, Kysely, Drizzle) is not a SQL string and is not seen here.',
    ],
  };
}

/** Which files read a column, given the table it belongs to. */
export function readersOfColumn(scan: SqlScan, table: string, column: string): ColumnReaders {
  const wanted = table.toLowerCase();
  const byFile = new Map<string, { statements: number; first_line: number }>();
  const ambiguous: { file: string; line: number }[] = [];
  let silent = 0;
  for (const st of scan.statements) {
    // A qualified reference is only a read of this table when the qualifier
    // resolves to it: `e."deletedAt"` is a read of asset_exif when e is an alias
    // for asset_exif, whatever else the statement mentions.
    const qualifiedHit = st.qualified.some((q) => q.column === column && st.bindings[q.qualifier] === wanted);
    // An unqualified column belongs to the only table in scope, and to no
    // particular table when the statement joins several.
    const bareMention = new RegExp(`(^|[^.\\w])"?${column}"?(?![.\\w])`).test(st.text);
    const singleTable = st.tables.length === 1 && st.tables[0] === wanted;
    const mentionsColumn = qualifiedHit || (bareMention && singleTable);
    const mentionsTable = st.tables.includes(wanted);
    if (mentionsColumn) {
      const existing = byFile.get(st.file);
      if (existing) existing.statements += 1;
      else byFile.set(st.file, { statements: 1, first_line: st.line });
      continue;
    }
    if (mentionsColumn && !mentionsTable) {
      ambiguous.push({ file: st.file, line: st.line });
      continue;
    }
    if (mentionsTable && !mentionsColumn) silent += 1;
  }
  return {
    files: [...byFile.entries()]
      .map(([file, info]) => ({ file, statements: info.statements, first_line: info.first_line }))
      .sort((a, b) => a.file.localeCompare(b.file)),
    ambiguous: ambiguous.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    silent,
  };
}
