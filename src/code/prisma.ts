import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * The schema edge: a Prisma field is renamed, so which files stop compiling?
 *
 * A Prisma field is declared, not discovered: `schema.prisma` is a small
 * declarative language with models, fields and attributes, so it is parsed into
 * declarations rather than matched with a pattern. A field that carries `@map`
 * keeps its column name when the field is renamed, which is why the parser
 * records it: a rename that does not move the column is a different edge.
 *
 * On the code side the question is narrower than a text search. A field is read
 * through the generated client in an object literal: `select: { signature: true }`,
 * `where: { signature: { contains: q } }`, `orderBy: { signature: 'asc' }`. A file
 * that merely uses the word is not affected, so the scan looks for the field as a
 * property of an object shaped like a Prisma argument, and asks whether the file
 * also names the model. Without the model it answers Check these rather than
 * guessing.
 */

export interface PrismaField {
  name: string;
  type: string;
  /** The column this field is pinned to, when `@map` names one. */
  map: string | null;
  optional: boolean;
  list: boolean;
}

export interface PrismaModel {
  name: string;
  /** The table this model is pinned to, when `@@map` names one. */
  map: string | null;
  fields: PrismaField[];
}

export interface PrismaSchema {
  file: string;
  models: PrismaModel[];
}

/** Parse one `schema.prisma` into its models and fields. */
export function parsePrismaSchema(file: string, text: string): PrismaSchema {
  const models: PrismaModel[] = [];
  let current: PrismaModel | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (line === '') continue;
    const open = /^model\s+(\w+)\s*\{$/.exec(line);
    if (open !== null) {
      current = { name: open[1] ?? '', map: null, fields: [] };
      continue;
    }
    if (line === '}') {
      if (current !== null) models.push(current);
      current = null;
      continue;
    }
    if (current === null) continue;
    const tableMap = /^@@map\("([^"]+)"\)/.exec(line);
    if (tableMap !== null) {
      current.map = tableMap[1] ?? null;
      continue;
    }
    if (line.startsWith('@@') || line.startsWith('@')) continue;
    const field = /^(\w+)\s+([\w[\]?]+)(.*)$/.exec(line);
    if (field === null) continue;
    const name = field[1] ?? '';
    const type = field[2] ?? '';
    const rest = field[3] ?? '';
    const map = /@map\("([^"]+)"\)/.exec(rest);
    current.fields.push({
      name,
      type: type.replace(/[[\]?]/g, ''),
      optional: type.includes('?'),
      list: type.includes('[]'),
      map: map === null ? null : (map[1] ?? null),
    });
  }
  return { file, models };
}

/** Every `schema.prisma` under a root, with its parsed models. */
export function readPrismaSchemas(root: string): PrismaSchema[] {
  const out: PrismaSchema[] = [];
  const stack = [root];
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
        if (['node_modules', 'dist', 'build', '.git', '.next'].includes(entry.name)) continue;
        stack.push(abs);
        continue;
      }
      if (entry.name !== 'schema.prisma') continue;
      try {
        out.push(parsePrismaSchema(abs, fs.readFileSync(abs, 'utf8')));
      } catch {
        /* an unreadable schema is not evidence either way */
      }
    }
  }
  return out;
}

const SOURCE_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'coverage', '.git', 'generated']);

/** The keys whose value is a Prisma field selection, filter or payload. */
const PRISMA_ARG_KEYS = new Set([
  'select',
  'include',
  'where',
  'data',
  'orderBy',
  'omit',
  'create',
  'update',
  'upsert',
  'connect',
  'disconnect',
  'cursor',
  'distinct',
  'by',
  'having',
]);

export interface PrismaReaders {
  /** Files that read the field through a Prisma argument and name the model. */
  files: { file: string; reads: { line: number; shape: string }[] }[];
  /** Files that read a field of that name in a Prisma argument but never name the model. */
  ambiguous: { file: string; line: number; shape: string }[];
}

function walkSources(root: string, out: string[]): void {
  const stack = [root];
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
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(abs);
        continue;
      }
      if (SOURCE_EXT.has(path.extname(entry.name))) out.push(abs);
    }
  }
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/**
 * Which files read `model.field` through the generated client.
 *
 * The field is looked for as a property name inside an object literal that sits
 * under a Prisma argument key (`select: { field: true }`). A file that names the
 * field that way but never names the model is reported as ambiguous, because the
 * scan has no types to say which model the object belongs to.
 */
export function prismaFieldReaders(root: string, model: string, field: string): PrismaReaders {
  const realRoot = path.resolve(root);
  const files: string[] = [];
  walkSources(realRoot, files);
  const camel = `${model[0]?.toLowerCase() ?? ''}${model.slice(1)}`;
  const modelRef = new RegExp(`\\b${camel}\\b|\\b${model}\\b`);
  const readers: PrismaReaders = { files: [], ambiguous: [] };

  for (const file of files) {
    let source: string;
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!source.includes(field)) continue;
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const reads: { line: number; shape: string }[] = [];
    let attributedRead = false;
    // A select is often built once and reused: `const baseSelect = { signature: true }`
    // passed later as `select: baseSelect`. The field is named in the declaration,
    // not at the call, so the declaration is resolved by name.
    const objectConsts = new Map<string, ts.ObjectLiteralExpression>();
    const collectConsts = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        ts.isObjectLiteralExpression(node.initializer)
      ) {
        objectConsts.set(node.name.text, node.initializer);
      }
      ts.forEachChild(node, collectConsts);
    };
    collectConsts(sf);
    // The object has to reach a Prisma call, not merely look like one: a test's
    // `expect.objectContaining({ select: { field: true } })` is a description of
    // a call, and renaming the field does not break it.
    const insidePrismaCall = (node: ts.Node): boolean => {
      let current: ts.Node | undefined = node.parent;
      while (current !== undefined) {
        if (ts.isCallExpression(current)) {
          return /(prisma|db|tx)\s*\.|\$transaction\s*\(/.test(current.expression.getText());
        }
        if (ts.isFunctionLike(current) || ts.isSourceFile(current)) return false;
        current = current.parent;
      }
      return false;
    };
    // A select is also attributed to a model by its type rather than by a call:
    // `const rawSelect = {...} satisfies Prisma.EmailAccountSelect`. The object
    // never reaches a Prisma call in that file, but the compiler checks it
    // against the model, so a field named inside it is a read of that model.
    const attributed = new Set<ts.ObjectLiteralExpression>();
    const noteAttribution = (expression: ts.Node | undefined, typeNode: ts.Node | undefined): void => {
      if (expression === undefined || typeNode === undefined) return;
      if (!ts.isObjectLiteralExpression(expression)) return;
      const typeText = typeNode.getText();
      const pattern = new RegExp(`\\bPrisma\\.${model}(Select|Include|WhereInput|WhereUniqueInput|CreateInput|UncheckedCreateInput|UpdateInput|UncheckedUpdateInput|OrderByWithRelationInput|GetPayload)\\b`);
      if (pattern.test(typeText)) attributed.add(expression);
    };
    const collectAttributed = (node: ts.Node): void => {
      if (ts.isSatisfiesExpression(node) || ts.isAsExpression(node)) noteAttribution(node.expression, node.type);
      if (ts.isVariableDeclaration(node)) noteAttribution(node.initializer, node.type);
      ts.forEachChild(node, collectAttributed);
    };
    collectAttributed(sf);

    const visit = (node: ts.Node): void => {
      // `select: baseSelect` is a property assignment whose value is an identifier.
      if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
        const key = node.name.text;
        if (PRISMA_ARG_KEYS.has(key) && ts.isIdentifier(node.initializer)) {
          const declared = objectConsts.get(node.initializer.text);
          if (declared !== undefined) {
            let reaches = false;
            let up: ts.Node | undefined = node.parent;
            while (up !== undefined) {
              if (ts.isCallExpression(up)) {
                reaches = /(prisma|db|tx)\s*\.|\$transaction\s*\(/.test(up.expression.getText());
                break;
              }
              if (ts.isFunctionLike(up) || ts.isSourceFile(up)) break;
              up = up.parent;
            }
            if (reaches) {
              for (const prop of declared.properties) {
                if (!ts.isPropertyAssignment(prop)) continue;
                const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
                if (name !== field) continue;
                const line = sf.getLineAndCharacterOfPosition(prop.getStart()).line + 1;
                reads.push({ line, shape: `${key}: ${node.initializer.text} (declared at line ${line})` });
              }
            }
          }
        }
      }
      if (ts.isObjectLiteralExpression(node) && attributed.has(node)) {
        for (const prop of node.properties) {
          const name =
            ts.isShorthandPropertyAssignment(prop) || ts.isPropertyAssignment(prop)
              ? ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
                ? prop.name.text
                : null
              : null;
          if (name !== field) continue;
          const line = sf.getLineAndCharacterOfPosition(prop.getStart()).line + 1;
          // The type reference names the model, so this read is not ambiguous
          // even when the file never spells the model's client name.
          attributedRead = true;
          reads.push({ line, shape: `Prisma.${model} literal (checked against the model at line ${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1})` });
        }
      }
      if (ts.isObjectLiteralExpression(node)) {
        const parent = node.parent;
        const parentKey =
          ts.isPropertyAssignment(parent) && (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name))
            ? parent.name.text
            : null;
        if (parentKey !== null && PRISMA_ARG_KEYS.has(parentKey) && insidePrismaCall(node)) {
          for (const prop of node.properties) {
            // `data: { signature }` is a shorthand property: the field is named
            // once, as the property itself, and a rename breaks it the same way.
            if (ts.isShorthandPropertyAssignment(prop)) {
              if (prop.name.text !== field) continue;
              const line = sf.getLineAndCharacterOfPosition(prop.getStart()).line + 1;
              reads.push({ line, shape: `${parentKey}: { ${field} } (shorthand)` });
              continue;
            }
            if (!ts.isPropertyAssignment(prop)) continue;
            const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
            if (name !== field) continue;
            const line = sf.getLineAndCharacterOfPosition(prop.getStart()).line + 1;
            reads.push({ line, shape: `${parentKey}: { ${field} ... }` });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (reads.length === 0) continue;
    const rel = toPosix(path.relative(realRoot, file));
    if (attributedRead || modelRef.test(source)) readers.files.push({ file: rel, reads });
    else readers.ambiguous.push({ file: rel, line: reads[0]?.line ?? 1, shape: reads[0]?.shape ?? '' });
  }

  readers.files.sort((a, b) => a.file.localeCompare(b.file));
  readers.ambiguous.sort((a, b) => a.file.localeCompare(b.file));
  return readers;
}

/** The models that declare a field, across the schemas given. */
export function modelsOfField(schemas: PrismaSchema[], field: string): string[] {
  const models = new Set<string>();
  for (const schema of schemas) {
    for (const model of schema.models) {
      if (model.fields.some((f) => f.name === field)) models.add(model.name);
    }
  }
  return [...models].sort();
}
