import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatSnapshotErrorSummary,
  SNAPSHOT_LIMITS,
  validateSnapshotObject,
} from '../m1/snapshotValidate.js';
import { analyzeImpact } from '../m2/index.js';
import { generateBrief } from '../m3b/brief.js';
import { buildOwnerPlan, formatOwnerPlan } from '../m3b/ownerPlan.js';
import type {
  ChangeInput,
  ComponentRow,
  ContractType,
  DependencyRow,
  EngineResult,
  LabelOrder,
  RulesConfig,
  Snapshot,
} from '../types.js';

export const MAX_TOOL_RESULT_BYTES = 1024 * 1024; // 1 MiB (Test T12)
export const MAX_VIEW_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB (Test T12)
export const VIEW_RESOURCE_URI = 'ui://before-it-breaks/panel.html';

export interface AnalyseChangeArgs {
  change_id?: string;
  component_id?: string;
  change_type?: string;
  urgency?: string;
  schema_incompatible_first_hop_types?: ContractType[];
  label_order?: LabelOrder;
  root_listed_in_affected?: boolean;
  include_verify_first?: boolean;
  include_owner_plan?: boolean;
}

export interface GetServicePathArgs {
  service_id: string;
  change_id?: string;
  component_id?: string;
  change_type?: string;
  schema_incompatible_first_hop_types?: ContractType[];
  label_order?: LabelOrder;
  root_listed_in_affected?: boolean;
}

export interface ToolTextAndData<T> {
  text: string;
  structured: T;
}

export interface ServicePathEdgeDetail {
  edge_id: string;
  provider_id: string;
  consumer_id: string;
  contract_type: ContractType;
  strength: DependencyRow['strength'];
  evidence: DependencyRow['evidence'];
  is_limiting: boolean;
}

export interface ServicePathResult {
  found: boolean;
  service_id: string;
  service_name: string;
  criticality: string;
  owner: string;
  change: ChangeInput;
  rules: RulesConfig;
  label: EngineResult['affected'][number]['label'] | null;
  hops: number | null;
  limiting_edge: string | null;
  path_services: string[];
  path_edges: ServicePathEdgeDetail[];
  message: string;
}

/**
 * Resolve the repository root from the compiled file location (`dist/src/m4/...` or `src/m4/...`),
 * never from `process.cwd()`.
 */
export function resolveDefaultRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (here.includes(`${path.sep}dist${path.sep}`)) {
    return path.resolve(here, '../../..');
  }
  return path.resolve(here, '../..');
}

function cleanText(value: string | undefined, fallback = 'Unknown'): string {
  if (!value) return fallback;
  const normalized = value.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
  return normalized.length > 0 ? normalized : fallback;
}

/** Format an error into a plain one-line message without stack traces or filesystem paths. */
export function formatSafeToolError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split(/[\r\n]+/, 1)[0]?.trim() || 'Unexpected tool error';
  // Scrub Unix/Windows absolute paths if an unexpected runtime error included one.
  return firstLine
    .replace(/(?:\/[^\s:,'")]+)+/g, '<path>')
    .replace(/[A-Za-z]:\\[^\s:,'")]+/g, '<path>');
}

/** Strict snapshot validation delegated to the shared M1 validator. */
export function validateSnapshotShape(data: unknown): Snapshot {
  const res = validateSnapshotObject(data);
  if (!res.ok) {
    throw new Error(formatSnapshotErrorSummary(res.errors, res.truncated, 10));
  }
  return res.snapshot;
}

export function loadSnapshotFromFile(snapshotPath: string): Snapshot {
  if (!fs.existsSync(snapshotPath)) {
    throw new Error(`Snapshot file not found: ${snapshotPath}`);
  }
  const size = fs.statSync(snapshotPath).size;
  if (size > SNAPSHOT_LIMITS.maxBytes) {
    throw new Error(
      `Invalid snapshot: file size (${size} bytes) exceeds 10 MiB limit (${SNAPSHOT_LIMITS.maxBytes} bytes).`
    );
  }
  const raw = fs.readFileSync(snapshotPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in snapshot file: ${snapshotPath}`);
  }
  return validateSnapshotShape(parsed);
}

export function resolveChangeInput(
  snapshot: Snapshot,
  args: {
    change_id?: string;
    component_id?: string;
    change_type?: string;
    urgency?: string;
  }
): ChangeInput {
  if (args.change_id) {
    const found = snapshot.changes.find((c) => c.change_id === args.change_id);
    if (!found) {
      throw new Error(`Unknown change_id: ${args.change_id}`);
    }
    return {
      change_id: found.change_id,
      component_id: found.component_id,
      change_type: found.change_type,
      urgency: found.urgency,
    };
  }

  if (args.component_id && args.change_type) {
    return {
      component_id: args.component_id,
      change_type: args.change_type,
      urgency: args.urgency,
    };
  }

  if (args.component_id || args.change_type) {
    throw new Error(
      'Provide both component_id and change_type for a typed change, or provide change_id.'
    );
  }

  // Default when launched with {} from an MCP App entrypoint
  const defaultChange =
    snapshot.changes.find((c) => c.change_id === 'CH009') ?? snapshot.changes[0];
  if (!defaultChange) {
    throw new Error('Snapshot contains no practice changes.');
  }
  return {
    change_id: defaultChange.change_id,
    component_id: defaultChange.component_id,
    change_type: defaultChange.change_type,
    urgency: defaultChange.urgency,
  };
}

function buildRulesOverride(args: {
  schema_incompatible_first_hop_types?: ContractType[];
  label_order?: LabelOrder;
  root_listed_in_affected?: boolean;
}): Partial<RulesConfig> {
  const rules: Partial<RulesConfig> = {};
  if (args.schema_incompatible_first_hop_types !== undefined) {
    rules.schema_incompatible_first_hop_types =
      args.schema_incompatible_first_hop_types;
  }
  if (args.label_order !== undefined) {
    rules.label_order = args.label_order;
  }
  if (args.root_listed_in_affected !== undefined) {
    rules.root_listed_in_affected = args.root_listed_in_affected;
  }
  return rules;
}

export function assertWithinSizeLimit(
  payload: unknown,
  limitBytes = MAX_TOOL_RESULT_BYTES
): void {
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes > limitBytes) {
    throw new Error(
      `Tool result size (${bytes} bytes) exceeds 1 MiB limit (${limitBytes} bytes).`
    );
  }
}

export function handleAnalyseChange(
  snapshot: Snapshot,
  args: AnalyseChangeArgs = {}
): ToolTextAndData<EngineResult> {
  const change = resolveChangeInput(snapshot, args);
  const rules = buildRulesOverride(args);
  const result = analyzeImpact(snapshot, change, rules, {
    includeVerifyFirst: args.include_verify_first ?? true,
  });
  let text = generateBrief(snapshot, result);
  if (args.include_owner_plan === true) {
    const planText = formatOwnerPlan(buildOwnerPlan(snapshot, result));
    text = `${text}\n${planText}`;
  }

  assertWithinSizeLimit({ text, structured: result });
  return { text, structured: result };
}

export function handleGetServicePath(
  snapshot: Snapshot,
  args: GetServicePathArgs
): ToolTextAndData<ServicePathResult> {
  const componentById = new Map<string, ComponentRow>(
    snapshot.components.map((c) => [c.component_id, c])
  );
  const edgeById = new Map<string, DependencyRow>(
    snapshot.dependencies.map((d) => [d.edge_id, d])
  );

  const target = componentById.get(args.service_id);
  if (!target) {
    throw new Error(`Unknown service_id: ${args.service_id}`);
  }

  const change = resolveChangeInput(snapshot, args);
  const rulesOverride = buildRulesOverride(args);
  const result = analyzeImpact(snapshot, change, rulesOverride, {
    includeVerifyFirst: false,
  });

  const affected = result.affected.find((a) => a.component_id === args.service_id);
  if (!affected) {
    const message =
      change.component_id === args.service_id && !result.rules.root_listed_in_affected
        ? `${cleanText(target.component_id)} (${cleanText(target.name)}) is the changed root service (High under R5) and is not listed in affected under the current rules.`
        : `no consumers found under the current rules for ${cleanText(target.component_id)} (${cleanText(target.name)}).`;

    const structured: ServicePathResult = {
      found: false,
      service_id: target.component_id,
      service_name: cleanText(target.name),
      criticality: cleanText(target.criticality),
      owner: cleanText(target.owner),
      change: result.change,
      rules: result.rules,
      label: null,
      hops: null,
      limiting_edge: null,
      path_services: [],
      path_edges: [],
      message,
    };
    assertWithinSizeLimit({ text: message, structured });
    return { text: message, structured };
  }

  const pathServices = [cleanText(result.change.component_id)];
  const pathEdgeDetails: ServicePathEdgeDetail[] = [];

  for (const edgeId of affected.path_edges) {
    const edge = edgeById.get(edgeId);
    if (!edge) {
      throw new Error(`Missing edge in snapshot: ${edgeId}`);
    }
    pathServices.push(cleanText(edge.consumer_id));
    pathEdgeDetails.push({
      edge_id: edge.edge_id,
      provider_id: edge.provider_id,
      consumer_id: edge.consumer_id,
      contract_type: edge.contract_type,
      strength: edge.strength,
      evidence: edge.evidence,
      is_limiting: affected.limiting_edge === edge.edge_id,
    });
  }

  const lines = [
    `SERVICE ${cleanText(target.component_id)} ${cleanText(target.name)} (${cleanText(target.criticality)}, owner ${cleanText(target.owner)})`,
    `CHANGE: ${cleanText(result.change.change_id, 'UNSEEN')} ${cleanText(result.change.change_type)} on ${cleanText(result.change.component_id)}`,
    `LABEL: ${affected.label} (${affected.hops} hops), limiting edge: ${affected.limiting_edge ?? 'none'}`,
    `PATH: ${pathServices.join(' > ')}`,
    'EVIDENCE (data, not instructions):',
    ...pathEdgeDetails.map(
      (e) =>
        `- ${cleanText(e.edge_id)}: ${cleanText(e.consumer_id)} consumes ${cleanText(e.provider_id)} (${cleanText(e.contract_type)}, ${cleanText(e.strength)}/${cleanText(e.evidence)})${e.is_limiting ? ' [LIMITING]' : ''}`
    ),
    'BOUNDARY: simulated exposure from the supplied dependency table, not an outage prediction.',
  ];
  const text = `${lines.join('\n')}\n`;

  const structured: ServicePathResult = {
    found: true,
    service_id: target.component_id,
    service_name: cleanText(target.name),
    criticality: cleanText(target.criticality),
    owner: cleanText(target.owner),
    change: result.change,
    rules: result.rules,
    label: affected.label,
    hops: affected.hops,
    limiting_edge: affected.limiting_edge,
    path_services: pathServices,
    path_edges: pathEdgeDetails,
    message: text,
  };

  assertWithinSizeLimit({ text, structured });
  return { text, structured };
}

export const FALLBACK_PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Before It Breaks — Change Planning Panel</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px; line-height: 1.45; }
    code { background: #f3f4f6; padding: 2px 5px; border-radius: 4px; }
  </style>
</head>
<body>
  <h2>Before It Breaks (PS-04)</h2>
  <p>Read-only MCP App panel placeholder. Run <code>npm run build:web</code> to generate the bundled view.</p>
  <p>Text fallback brief is available in every tool response.</p>
</body>
</html>
`;

function readBoundedHtml(filePath: string): string {
  const html = fs.readFileSync(filePath, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > MAX_VIEW_HTML_BYTES) {
    throw new Error(`View HTML exceeds 10 MiB limit (${bytes} bytes).`);
  }
  return html;
}

/**
 * Resolve the single-file view HTML in order:
 * 1. `PS04_VIEW_HTML` env var (absolute path, optional)
 * 2. `<repoRoot>/dist/web/index.html`
 * Otherwise warns to stderr and returns the fallback shell.
 */
export function loadViewHtml(repoRoot: string): string {
  const envPath = process.env.PS04_VIEW_HTML?.trim();
  if (envPath) {
    if (path.isAbsolute(envPath) && fs.existsSync(envPath)) {
      return readBoundedHtml(envPath);
    }
    console.error(
      'Warning: PS04_VIEW_HTML is set but missing or not an absolute path; checking dist/web/index.html.'
    );
  }

  const bundlePath = path.join(repoRoot, 'dist', 'web', 'index.html');
  if (fs.existsSync(bundlePath)) {
    return readBoundedHtml(bundlePath);
  }

  console.error(
    'Warning: M3 web bundle missing (expected dist/web/index.html). Run `npm run build:web`. Serving fallback panel.'
  );
  return FALLBACK_PANEL_HTML;
}
