import ts from 'typescript';
import type { ModuleExport, ModuleImport, ModuleSummary } from './types.js';

function hasExportModifier(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function hasDefaultModifier(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
}

function declarationName(node: ts.Node): string | null {
  const named = node as { name?: ts.Node & { text?: string } };
  const name = named.name;
  if (!name) return null;
  return typeof name.text === 'string' ? name.text : name.getText();
}

function isTypeOnlyDeclaration(node: ts.Node): boolean {
  return (
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isTypeParameterDeclaration(node)
  );
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/**
 * A stable fingerprint of a declaration: its text with whitespace collapsed and comments
 * removed, so reformatting does not read as a change but a changed parameter list does.
 */
function signatureOf(sourceFile: ts.SourceFile, node: ts.Node): string {
  // The header only, never the body: a body-only edit is not a surface change, and a rename
  // inside a body must not ripple into unrelated exports.
  const header = (from: ts.Node, body: ts.Node): string =>
    sourceFile.text.slice(from.getStart(sourceFile), body.getStart(sourceFile));

  let text: string;
  if (ts.isVariableStatement(node)) {
    text = node.declarationList.declarations
      .map((decl) => {
        const init = decl.initializer;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && init.body) {
          return header(decl, init.body);
        }
        return decl.getText(sourceFile);
      })
      .join(' ');
  } else {
    const withBody = node as ts.Node & { body?: ts.Node };
    if (withBody.body && (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node))) {
      text = header(node, withBody.body);
    } else {
      text = node.getText(sourceFile);
    }
  }

  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

/**
 * Per-file module summary: what this file exports (local and re-exported, with the source
 * specifier and the name it re-exports), what it imports (imported name, local name, form,
 * type-only), and how any namespace import is used. Syntax only; no type checker.
 */
export function summarizeModule(sourceFile: ts.SourceFile): ModuleSummary {
  const exports: ModuleExport[] = [];
  const imports: ModuleImport[] = [];
  const namespaceLocals = new Set<string>();

  const pushExport = (entry: ModuleExport): void => {
    exports.push(entry);
  };

  for (const stmt of sourceFile.statements) {
    // export { a, b as c } [from 'x']  |  export * from 'x'  |  export * as ns from 'x'
    if (ts.isExportDeclaration(stmt)) {
      const specifier = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : undefined;
      const typeOnly = stmt.isTypeOnly;
      if (!stmt.exportClause) {
        // export * from './x'
        if (specifier) {
          pushExport({
            name: '*',
            kind: 'reexport-star',
            from: specifier,
            type_only: typeOnly,
            line: lineOf(sourceFile, stmt),
          });
        }
        continue;
      }
      if (ts.isNamespaceExport(stmt.exportClause)) {
        // export * as ns from './x'
        pushExport({
          name: stmt.exportClause.name.text,
          kind: 'reexport-namespace',
          from: specifier,
          imported: '*',
          type_only: typeOnly,
          line: lineOf(sourceFile, stmt),
        });
        continue;
      }
      // export { ... } [from './x']
      for (const el of stmt.exportClause.elements) {
        const exportedName = el.name.text;
        const localName = el.propertyName ? el.propertyName.text : el.name.text;
        if (specifier) {
          pushExport({
            name: exportedName,
            kind: 'reexport',
            from: specifier,
            imported: localName,
            type_only: typeOnly || el.isTypeOnly,
            line: lineOf(sourceFile, stmt),
          });
        } else {
          pushExport({
            name: exportedName,
            kind: 'local',
            local: localName,
            type_only: typeOnly || el.isTypeOnly,
            line: lineOf(sourceFile, stmt),
          });
        }
      }
      continue;
    }

    // export default <expr>  |  export = <expr>
    if (ts.isExportAssignment(stmt)) {
      pushExport({
        name: stmt.isExportEquals ? 'export=' : 'default',
        kind: 'local',
        local: 'default',
        type_only: false,
        line: lineOf(sourceFile, stmt),
      });
      continue;
    }

    // Declarations carrying an export modifier (function, class, const, interface, type, enum, namespace).
    if (hasExportModifier(stmt)) {
      const isDefault = hasDefaultModifier(stmt);
      if (isDefault) {
        pushExport({
          name: 'default',
          kind: 'local',
          local: declarationName(stmt) ?? 'default',
          type_only: isTypeOnlyDeclaration(stmt),
          line: lineOf(sourceFile, stmt),
          signature: signatureOf(sourceFile, stmt),
        });
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          const name = declarationName(decl);
          if (name) {
            pushExport({
              name,
              kind: 'local',
              local: name,
              type_only: false,
              line: lineOf(sourceFile, stmt),
              signature: signatureOf(sourceFile, stmt),
            });
          }
        }
      } else {
        const name = declarationName(stmt);
        if (name) {
          pushExport({
            name,
            kind: 'local',
            local: name,
            type_only: isTypeOnlyDeclaration(stmt),
            line: lineOf(sourceFile, stmt),
            signature: signatureOf(sourceFile, stmt),
          });
        }
      }
    }

    // Imports (the reference edges are extracted elsewhere; this keeps the names).
    if (ts.isImportDeclaration(stmt)) {
      const specifier = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : null;
      if (!specifier) continue;
      const clause = stmt.importClause;
      const line = lineOf(sourceFile, stmt);
      if (!clause) {
        imports.push({ specifier, form: 'side-effect', type_only: false, line });
        continue;
      }
      const clauseTypeOnly = clause.isTypeOnly;
      if (clause.name) {
        imports.push({
          specifier,
          form: 'default',
          imported: 'default',
          local: clause.name.text,
          type_only: clauseTypeOnly,
          line,
        });
      }
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        namespaceLocals.add(bindings.name.text);
        imports.push({
          specifier,
          form: 'namespace',
          imported: '*',
          local: bindings.name.text,
          type_only: clauseTypeOnly,
          line,
        });
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          imports.push({
            specifier,
            form: 'named',
            imported: el.propertyName ? el.propertyName.text : el.name.text,
            local: el.name.text,
            type_only: clauseTypeOnly || el.isTypeOnly,
            line,
          });
        }
      }
      continue;
    }

    if (ts.isImportEqualsDeclaration(stmt)) {
      const ref = stmt.moduleReference;
      const specifier =
        ts.isExternalModuleReference(ref) && ref.expression && ts.isStringLiteral(ref.expression)
          ? ref.expression.text
          : null;
      if (specifier) {
        imports.push({
          specifier,
          form: 'import-equals',
          imported: '*',
          local: stmt.name.text,
          type_only: stmt.isTypeOnly,
          line: lineOf(sourceFile, stmt),
        });
      }
    }
  }

  // Namespace usage: `ns.foo` is a static access to `foo`; anything else (element access,
  // passing the namespace around) is an escape and the walk treats it as "could be anything".
  const accesses = new Set<string>();
  let escapes = false;
  if (namespaceLocals.size > 0) {
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const base = node.expression.text;
        if (namespaceLocals.has(base)) {
          accesses.add(node.name.text);
          ts.forEachChild(node.name, visit);
          return;
        }
      }
      if (ts.isIdentifier(node) && namespaceLocals.has(node.text)) {
        const parent = node.parent;
        const isPropertyBase =
          parent && ts.isPropertyAccessExpression(parent) && parent.expression === node;
        const isDeclaration = parent && ts.isNamespaceImport(parent);
        if (!isPropertyBase && !isDeclaration) {
          escapes = true;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  exports.sort((a, b) =>
    a.name !== b.name ? (a.name < b.name ? -1 : 1) : a.line - b.line
  );
  imports.sort((a, b) =>
    a.line !== b.line ? a.line - b.line : a.specifier < b.specifier ? -1 : 1
  );

  return {
    exports,
    imports,
    namespace_accesses: [...accesses].sort(),
    namespace_escapes: escapes,
  };
}
