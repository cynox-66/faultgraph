import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { nodeFs } from '../src/code/fs.js';
import { scanCodebase } from '../src/code/scan.js';
import { validateCodeGraph } from '../src/code/validate.js';

const kyRoot = process.env.FAULTLINE_GOLDEN_KY?.trim();

describe('T25 Optional external golden test (sindresorhus/ky)', () => {
  it(
    'scans local ky checkout (source + test) and matches exact 77 files and 182 distinct (from, to) file pairs',
    { skip: !kyRoot ? 'FAULTLINE_GOLDEN_KY not set (manual opt-in only)' : false },
    async (t) => {
      const { graph } = await scanCodebase(nodeFs(kyRoot!), {
        includeDirs: ['source', 'test'],
      });
      assert.equal(validateCodeGraph(graph).ok, true);
      assert.equal(graph.stats.files, 77);

      const distinctPairs = new Set(graph.edges.map((e) => `${e.from}\0${e.to}`));
      assert.equal(distinctPairs.size, 182);

      // Log (do not assert) extra breakdown counts
      t.diagnostic(
        `ky scan: files=${graph.stats.files}, distinct_pairs=${distinctPairs.size}, total_edges=${graph.stats.edges}, type_only=${graph.stats.type_only_edges}, dynamic=${graph.stats.dynamic_edges}, computed_dynamic=${graph.stats.computed_dynamic}`
      );
    }
  );
});
