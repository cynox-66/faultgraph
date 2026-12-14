import type { CODE_EXTRACTOR_NAME, CODEGRAPH_SCHEMA, CodeLimitValues } from './limits.js';

export type EdgeKind =
  | 'import'
  | 'side-effect-import'
  | 'export-from'
  | 'import-equals'
  | 'require'
  | 'dynamic-import'
  | 'type-import-expr'
  | 'triple-slash';

export type ExternalDeclared =
  | 'dependency'
  | 'devDependency'
  | 'peerDependency'
  | 'optionalDependency'
  | 'undeclared'
  | 'node-core';

export type UnresolvedClass =
  | 'relative'
  | 'bare-declared'
  | 'bare-undeclared'
  | 'workspace-package'
  | 'computed-dynamic'
  | 'absolute'
  | 'outside-root';

export type CodeGraphSourceKind = 'local-folder' | 'github-url' | 'upload';

export interface CodeGraphSource {
  kind: CodeGraphSourceKind;
  url?: string;
  ref?: string;
  commit?: string;
}

export interface CodeGraphExtractor {
  name: typeof CODE_EXTRACTOR_NAME;
  version: string;
  typescript: string;
  node: string;
}

export interface CodeGraphConfig {
  tsconfig: string | null;
  tsconfig_errors: string[];
  paths_aliases_applied: boolean;
  project_references_not_followed: string[];
  workspaces_detected: boolean;
  workspace_packages: string[];
}

export type ModuleExportKind = 'local' | 'reexport' | 'reexport-star' | 'reexport-namespace';

/** One thing a file exports, and where it comes from when it is a re-export. */
export interface ModuleExport {
  /** Name importers use. '*' for a star re-export. */
  name: string;
  kind: ModuleExportKind;
  /** Local declaration name, for kind 'local'. */
  local?: string;
  /** Source specifier, for re-exports. */
  from?: string;
  /** Name in the source module, for re-exports ('*' for namespace re-exports). */
  imported?: string;
  type_only: boolean;
  line: number;
  /** Normalised declaration text, so two scans can tell a signature change from a rename. */
  signature?: string;
}

export type ModuleImportForm =
  | 'named'
  | 'default'
  | 'namespace'
  | 'side-effect'
  | 'import-equals';

/** One binding a file takes from another module. */
export interface ModuleImport {
  specifier: string;
  form: ModuleImportForm;
  /** Name in the source module ('default' for a default import, '*' for a namespace). */
  imported?: string;
  /** Local binding name. */
  local?: string;
  type_only: boolean;
  line: number;
}

/** Per-file module surface, syntax only. */
export interface ModuleSummary {
  exports: ModuleExport[];
  imports: ModuleImport[];
  /** Property names read off namespace imports (`ns.foo`). */
  namespace_accesses: string[];
  /** True when a namespace binding is used in a way that cannot be followed statically. */
  namespace_escapes: boolean;
}

export interface CodeGraphFile {
  id: string;
  ext: string;
  bytes: number;
  lines: number;
  parse_errors: number;
  digest: string;
  /** Export/import surface. Absent on graphs scanned before summaries existed. */
  module?: ModuleSummary;
}

export interface CodeGraphEdge {
  /** Importer file ID. */
  from: string;
  /** Imported file ID. */
  to: string;
  kind: EdgeKind;
  type_only: boolean;
  line: number;
}

export interface CodeGraphExternal {
  package: string;
  importers: number;
  declared: ExternalDeclared;
}

export interface CodeGraphUnresolved {
  from: string;
  specifier: string;
  class: UnresolvedClass;
  line: number;
}

export interface CodeGraphUnsupportedExt {
  ext: string;
  count: number;
}

export interface CodeGraphSkipped {
  symlinks: number;
  over_file_cap: number;
  declaration_files: number;
  unsupported_names: number;
  unsupported: CodeGraphUnsupportedExt[];
}

export interface CodeGraphStats {
  files: number;
  edges: number;
  type_only_edges: number;
  dynamic_edges: number;
  computed_dynamic: number;
  unresolved: number;
  parse_error_files: number;
  declaration_imports: number;
  json_imports: number;
  truncated: boolean;
}

export interface CodeGraph {
  schema: typeof CODEGRAPH_SCHEMA;
  graph_id: string;
  root_label: string;
  source: CodeGraphSource;
  scanned_at: string;
  extractor: CodeGraphExtractor;
  config: CodeGraphConfig;
  files: CodeGraphFile[];
  edges: CodeGraphEdge[];
  external: CodeGraphExternal[];
  unresolved: CodeGraphUnresolved[];
  skipped: CodeGraphSkipped;
  stats: CodeGraphStats;
  limits: CodeLimitValues;
  warnings: string[];
}

export interface CodeGraphValidationError {
  section: string;
  index: number;
  message: string;
}

export type CodeGraphValidationResult =
  | { ok: true; graph: CodeGraph }
  | { ok: false; errors: CodeGraphValidationError[]; truncated: boolean };
