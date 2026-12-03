#!/usr/bin/env node
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { nodeFs } from '../dist/src/code/fs.js';
import { scanCodebase } from '../dist/src/code/scan.js';

const target = process.argv[2] ?? '.';
const resolved = path.resolve(target);

const startHeap = process.memoryUsage().heapUsed;
const t0 = performance.now();
const { graph } = await scanCodebase(nodeFs(resolved));
const elapsedMs = performance.now() - t0;
const endHeap = process.memoryUsage().heapUsed;
const heapDeltaMb = (endHeap - startHeap) / (1024 * 1024);
const endHeapMb = endHeap / (1024 * 1024);

console.log(
  JSON.stringify(
    {
      target,
      root_label: graph.root_label,
      graph_id: graph.graph_id,
      files: graph.stats.files,
      edges: graph.stats.edges,
      type_only_edges: graph.stats.type_only_edges,
      dynamic_edges: graph.stats.dynamic_edges,
      unresolved: graph.stats.unresolved,
      truncated: graph.stats.truncated,
      elapsed_ms: Number(elapsedMs.toFixed(1)),
      heap_used_mb: Number(endHeapMb.toFixed(2)),
      heap_delta_mb: Number(heapDeltaMb.toFixed(2)),
      node: process.version,
    },
    null,
    2
  )
);
