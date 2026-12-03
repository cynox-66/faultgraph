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

export interface CodeGraphFile {
  id: string;
  ext: string;
  bytes: number;
  lines: number;
  parse_errors: number;
  digest: string;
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
