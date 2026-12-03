#!/usr/bin/env node
/**
 * Manual-only verification script (NOT run by npm test / npm run verify).
 * Fetches sindresorhus/ky at pinned commit 3541888878c4d303a8bc2ad61815f4e048f55a5d
 * via the production URL ingest, zip reader, zipFs, and scanner.
 */
import { scanCodebase } from '../dist/src/code/scan.js';
import { validateCodeGraph } from '../dist/src/code/validate.js';
import { fetchGitHubArchive, parseGitHubRepoUrl } from '../dist/src/server/github.js';
import { buildZipIncompleteNotices, createZipFs } from '../dist/src/server/zipFs.js';
import { prepareZipArchive } from '../dist/src/server/zipReader.js';

const TARGET_URL =
  'https://github.com/sindresorhus/ky/tree/3541888878c4d303a8bc2ad61815f4e048f55a5d';

const parsed = parseGitHubRepoUrl(TARGET_URL);
const { arrayBuffer, bytes } = await fetchGitHubArchive(parsed);
const archive = prepareZipArchive(Buffer.from(arrayBuffer));
const rootLabel = `${parsed.owner}/${parsed.repo}`;
const zipFs = createZipFs(archive, rootLabel);

const { graph } = await scanCodebase(zipFs, {
  rootLabel,
  source: {
    kind: 'github-url',
    url: parsed.canonicalUrl,
    ref: parsed.ref,
    ...(archive.commit ? { commit: archive.commit } : {}),
  },
});

const valid = validateCodeGraph(graph);
const counters = zipFs.getCounters();
const notices = buildZipIncompleteNotices(counters);

console.log(
  JSON.stringify(
    {
      url: TARGET_URL,
      downloaded_bytes: bytes,
      graph_id: graph.graph_id,
      valid: valid.ok,
      commit: graph.source.commit,
      files: graph.stats.files,
      edges: graph.stats.edges,
      type_only_edges: graph.stats.type_only_edges,
      dynamic_edges: graph.stats.dynamic_edges,
      unresolved: graph.stats.unresolved,
      truncated: graph.stats.truncated,
      counters,
      notices,
    },
    null,
    2
  )
);
