# Data contract

Everyone codes against these shapes. Change them only through Dev and update this file in the same commit.

## Workbook sheets (supplied by the organizers)
- **Components**: component_id, name, domain, type, criticality, version, owner
- **Dependencies**: edge_id, consumer_id, provider_id, contract_type, strength, evidence
- **Telemetry**: observation_id, timestamp, consumer_id, provider_id, calls, status, latency_ms
- **Changes**: change_id, component_id, change_type, description, urgency
- **Rules**: R1 to R6 (see docs/04)

Facts checked on the released file: 107 unique edge ids, no dangling endpoints, no self-loops, no duplicate service pairs, two two-service cycles (S042 with S047, S032 with S037), telemetry only on declared pairs. Contract types: API, Data, Event, Auth. Strength: Hard, Soft, Unknown. Evidence: Confirmed, Observed, Inferred. Blank cell means unknown (Readme sheet).

## Strict JSON snapshot validation and limits (`src/m1/snapshotValidate.ts`)
Every JSON entry point (`npm run mcp`, `npm run analyze`, and the browser Load map screen) validates `snapshot.json` or uploaded JSON through the shared browser-safe `validateSnapshotObject` validator before any analysis runs:
- **Order of checks**: (1) file/upload size <= `10 MiB` (`10,485,760` bytes) checked before reading/parsing; (2) top-level plain object, `snapshot_id` non-empty string `<= 80` chars without control characters, and array length bounds checked before row validation; (3) row-level validation reusing the M1 sheet rules (unique IDs, existing endpoints, no self-loops, valid `contract_type`/`strength`/`evidence`, finite non-negative numbers for `calls` and `latency_ms`).
- **Row limits**: `components <= 5,000`, `dependencies <= 50,000`, `telemetry <= 200,000`, `changes <= 5,000`.
- **Type & safety rules**: JSON numbers (`calls`, `latency_ms`) must be finite numbers (numeric strings, `NaN`, `Infinity` are rejected). Unknown top-level keys and unknown row fields are ignored (reported as warnings) and `__proto__`/`constructor`/`prototype` keys are never copied. Dependency `evidence: "Unknown"` produced by the workbook importer from blank cells is accepted. Collected errors are capped at `200` (`truncated: true` when more exist) with control characters stripped and offending cell values truncated to `80` characters.

## Engine input
```
snapshot: { snapshot_id, components[], dependencies[], telemetry[], changes[] }
change:   { change_id?, component_id, change_type, urgency? }      // change_type from the Changes sheet, e.g. "Unavailable", "Event incompatible"
rules:    { schema_incompatible_first_hop_types: string[],
            label_order: "High>Degraded>Uncertain" | "High>Uncertain>Degraded",
            root_listed_in_affected: boolean,
            unknown_or_inferred?: "Uncertain" }
```

## Engine output (result JSON)
```
{
  change, rules, counts: {High, Degraded, Uncertain},
  affected: [ { component_id, label, hops, path_edges: [edge_id...], limiting_edge } ],
  verify_first: [ { edge_id, score, if_confirmed_changes: [ids], if_absent_changes: [ids] } ],
  warnings: [ string ]
}
```
`path_edges` is ordered from the changed service outward. `limiting_edge` is the edge that sets the label (null for High). Brief and view look up component display fields (`name`, `criticality`, `owner`) and edge details (`consumer_id`, `provider_id`, `contract_type`, `strength`, `evidence`) from `snapshot` by ID. For `Unknown` strength edges in `verify_first`, `if_confirmed_changes` is the union of services whose label or presence changes when confirmed as `Hard` or `Soft`. A real example is `fixtures/ch009.result.json`.

## Batch input and export format (our assumption, docs/10 question 4)
The organizers have not specified a batch or pair-export serialization format. Both `npm run analyze --batch` (`src/m2/cli.ts`) and the browser Batch panel use `src/m2/batch.ts`:
- **Batch input limits**: max `2 MiB` file size (checked before reading), max `1,000` rows.
- **CSV input**: RFC 4180 quoting, UTF-8 BOM tolerated, blank lines skipped; required headers `component_id`, `change_type`; optional `change_id`, `urgency`.
- **JSON input**: array of `{ component_id, change_type, change_id?, urgency? }`. If `change_id` exists in `snapshot.changes`, it must match `component_id` and `change_type`.
- **Bad rows**: unknown service, unsupported `change_type`, missing required field, or `change_id` mismatch produce a row-level error without aborting the batch.
- **JSON export** (our assumption): `{ meta: { snapshot_id, map_label, rules, generated_by: "Faultline", format_note }, rows: [{ index, change_id?, component_id, change_type, ok, error?, affected: [{ component_id, label, hops, limiting_edge }] }] }`. Identifiers and text are never altered in JSON.
- **CSV export** (our assumption): LF-only lines with header `row,change_id,changed_component,change_type,affected_component,label,hops,limiting_edge,status,message`. Empty downstream emits one row with `status=ok` and `message="no consumers found under the current rules"`. Error rows emit one row with `status=error`. To block spreadsheet formula injection, CSV cells starting with `=`, `+`, `-`, `@`, tab, or CR are prefixed with `'` (note: this alters that cell's literal text in CSV only).

## Hypothetical what-if and owner checklist contracts
- **What-if (`src/m2/whatif.ts`, MCP tool `what_if_edge`)**: read-only comparison over an `Uncertain` edge (`confirm` for known `Hard`/`Soft` strength; `confirm-as-hard` or `confirm-as-soft` for `Unknown`/blank strength; `absent` to remove the edge). Never mutates the snapshot; outputs carry the explicit `HYPOTHETICAL` boundary notice.
- **Owner checklist (`src/m3b/ownerPlan.ts`, `analyse_change` optional `include_owner_plan` boolean, default `false`)**: groups affected services by `owner` and first-hop edge, lists stored edge attributes without turning engine labels into evidence claims, and generates fixed-template verification questions (`Q1`–`Q4`).

## Error shapes
- A change on a service that does not exist: error, never an empty result.
- Bad data on load: a list of rows with the reason; the snapshot is not created or loaded.
- Output for no affected services: an empty `affected` list plus the sentence "no consumers found under the current rules" (never "safe").
- The challenge book gives no required output file format. We assume the result JSON, brief text, and batch exports above; see docs/10.
