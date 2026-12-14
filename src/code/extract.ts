import ts from 'typescript';
import { summarizeModule } from './modules.js';
import type { EdgeKind, ModuleSummary } from './types.js';

if (!ts.version.startsWith('5.')) {
  throw new Error(`Faultgraph needs TypeScript 5.x; found ${ts.version}`);
}

export const TYPESCRIPT_VERSION: string = ts.version;

export interface ExtractedReference {
  specifier: string;
  kind: EdgeKind;
  type_only: boolean;
  line: number;
  isTripleSlashTypes?: boolean;
  isComputedDynamic?: boolean;
}

export interface FileExtractionResult {
  references: ExtractedReference[];
  parseErrors: number;
  /** Export/import surface for the symbol-level walk. */
  summary: ModuleSummary;
}

export function scriptKindFromPath(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function getLineNumber(sourceFile: ts.SourceFile, pos: number): number {
  const safePos = Math.max(0, Math.min(pos, sourceFile.text.length));
  return sourceFile.getLineAndCharacterOfPosition(safePos).line + 1;
}

function getStringLiteralText(expr: ts.Expression): string | null {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  return null;
}

/**
 * Extracts all static import/export/require/dynamic/triple-slash references from one
 * JS/TS source file using the TypeScript 5.x compiler AST (no type-checker, no code execution).
 */
export function extractSourceReferences(
  filePath: string,
  sourceText: string
): FileExtractionResult {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFromPath(filePath)
  );

  const parseDiagnostics = (
    sourceFile as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }
  ).parseDiagnostics;
  const parseErrors = Array.isArray(parseDiagnostics) ? parseDiagnostics.length : 0;

  const references: ExtractedReference[] = [];

  // Triple-slash /// <reference path="..." /> (compile-time only => type_only true)
  for (const ref of sourceFile.referencedFiles) {
    const spec = ref.fileName.trim();
    if (!spec) continue;
    references.push({
      specifier: spec,
      kind: 'triple-slash',
      type_only: true,
      line: getLineNumber(sourceFile, ref.pos),
    });
  }

  // Triple-slash /// <reference types="..." /> (external types package only, never an edge)
  for (const ref of sourceFile.typeReferenceDirectives) {
    const spec = ref.fileName.trim();
    if (!spec) continue;
    references.push({
      specifier: spec,
      kind: 'triple-slash',
      type_only: true,
      line: getLineNumber(sourceFile, ref.pos),
      isTripleSlashTypes: true,
    });
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text.trim();
        if (spec) {
          const line = getLineNumber(sourceFile, node.getStart(sourceFile));
          const ic = node.importClause;
          if (!ic) {
            references.push({
              specifier: spec,
              kind: 'side-effect-import',
              type_only: false,
              line,
            });
          } else if (ic.isTypeOnly) {
            references.push({
              specifier: spec,
              kind: 'import',
              type_only: true,
              line,
            });
          } else if (!ic.name && ic.namedBindings && ts.isNamedImports(ic.namedBindings)) {
            if (ic.namedBindings.elements.length === 0) {
              // Empty named clause `import {} from "x"` is runtime side-effect-import.
              references.push({
                specifier: spec,
                kind: 'side-effect-import',
                type_only: false,
                line,
              });
            } else {
              const allTypeOnly = ic.namedBindings.elements.every((el) => el.isTypeOnly);
              references.push({
                specifier: spec,
                kind: 'import',
                type_only: allTypeOnly,
                line,
              });
            }
          } else {
            // Default binding (with or without named bindings) or namespace import is runtime unless clause isTypeOnly.
            references.push({
              specifier: spec,
              kind: 'import',
              type_only: false,
              line,
            });
          }
        }
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text.trim();
        if (spec) {
          const line = getLineNumber(sourceFile, node.getStart(sourceFile));
          let typeOnly = Boolean(node.isTypeOnly);
          if (
            !typeOnly &&
            node.exportClause &&
            ts.isNamedExports(node.exportClause) &&
            node.exportClause.elements.length > 0
          ) {
            typeOnly = node.exportClause.elements.every((el) => el.isTypeOnly);
          }
          references.push({
            specifier: spec,
            kind: 'export-from',
            type_only: typeOnly,
            line,
          });
        }
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        const spec = node.moduleReference.expression.text.trim();
        if (spec) {
          references.push({
            specifier: spec,
            kind: 'import-equals',
            type_only: Boolean(node.isTypeOnly),
            line: getLineNumber(sourceFile, node.getStart(sourceFile)),
          });
        }
      }
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const firstArg = node.arguments[0];
        const line = getLineNumber(sourceFile, node.getStart(sourceFile));
        const literal = getStringLiteralText(firstArg);
        if (literal !== null) {
          const spec = literal.trim();
          if (spec) {
            references.push({
              specifier: spec,
              kind: 'dynamic-import',
              type_only: false,
              line,
            });
          }
        } else {
          references.push({
            specifier: firstArg.getText(sourceFile),
            kind: 'dynamic-import',
            type_only: false,
            line,
            isComputedDynamic: true,
          });
        }
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length === 1
      ) {
        const literal = getStringLiteralText(node.arguments[0]);
        if (literal !== null) {
          const spec = literal.trim();
          if (spec) {
            references.push({
              specifier: spec,
              kind: 'require',
              type_only: false,
              line: getLineNumber(sourceFile, node.getStart(sourceFile)),
            });
          }
        }
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        const spec = node.argument.literal.text.trim();
        if (spec) {
          references.push({
            specifier: spec,
            kind: 'type-import-expr',
            type_only: true,
            line: getLineNumber(sourceFile, node.getStart(sourceFile)),
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return { references, parseErrors, summary: summarizeModule(sourceFile) };
}
