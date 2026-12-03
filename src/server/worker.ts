import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { nodeFs } from '../code/fs.js';
import { scanCodebase } from '../code/scan.js';
import type { CodeGraph } from '../code/types.js';
import { validateCodeGraph, formatCodeGraphErrorSummary } from '../code/validate.js';
import { buildZipIncompleteNotices, createZipFs, type ZipFsCounters } from './zipFs.js';
import { prepareZipArchive } from './zipReader.js';

export type WorkerScanInput =
  | {
      kind: 'local';
      realRoot: string;
      rootLabel: string;
      deadlineMs: number;
    }
  | {
      kind: 'github';
      archiveBuffer: ArrayBuffer;
      owner: string;
      repo: string;
      ref: string;
      canonicalUrl: string;
      deadlineMs: number;
      /** Optional lower cumulative inflate budget (actual inflated bytes) for hosted scans. */
      maxInflateBudgetBytes?: number;
    };

export type WorkerScanOutput =
  | {
      ok: true;
      graph: CodeGraph;
      notices: string[];
      counters?: ZipFsCounters;
    }
  | {
      ok: false;
      code: string;
      message: string;
      statusCode?: number;
    };

async function runWorker(): Promise<void> {
  if (!parentPort) {
    throw new Error('Missing worker parentPort.');
  }

  const task = workerData as WorkerScanInput;
  try {
    if (task.kind === 'local') {
      const scanFs = nodeFs(task.realRoot, { rootLabel: task.rootLabel });
      const { graph } = await scanCodebase(scanFs, {
        rootLabel: task.rootLabel,
        source: { kind: 'local-folder' },
        limits: { scan_deadline_ms: task.deadlineMs },
      });

      const check = validateCodeGraph(graph);
      if (!check.ok) {
        parentPort.postMessage({
          ok: false,
          code: 'INVALID_GRAPH',
          message: formatCodeGraphErrorSummary(check.errors, check.truncated, 5),
          statusCode: 500,
        } satisfies WorkerScanOutput);
        return;
      }

      parentPort.postMessage({
        ok: true,
        graph: check.graph,
        notices: [],
      } satisfies WorkerScanOutput);
      return;
    }

    if (task.kind === 'github') {
      const buf = Buffer.from(task.archiveBuffer);
      const archive = prepareZipArchive(buf);
      const rootLabel = `${task.owner}/${task.repo}`;
      const zipFs = createZipFs(archive, rootLabel, task.maxInflateBudgetBytes);

      const { graph } = await scanCodebase(zipFs, {
        rootLabel,
        source: {
          kind: 'github-url',
          url: task.canonicalUrl,
          ref: task.ref,
          ...(archive.commit ? { commit: archive.commit } : {}),
        },
        limits: { scan_deadline_ms: task.deadlineMs },
      });

      const counters = zipFs.getCounters();
      const notices = buildZipIncompleteNotices(
        counters,
        task.maxInflateBudgetBytes
      );

      const check = validateCodeGraph(graph);
      if (!check.ok) {
        parentPort.postMessage({
          ok: false,
          code: 'INVALID_GRAPH',
          message: formatCodeGraphErrorSummary(check.errors, check.truncated, 5),
          statusCode: 500,
        } satisfies WorkerScanOutput);
        return;
      }

      parentPort.postMessage({
        ok: true,
        graph: check.graph,
        notices,
        counters,
      } satisfies WorkerScanOutput);
      return;
    }

    parentPort.postMessage({
      ok: false,
      code: 'BAD_TASK',
      message: 'Unsupported worker task.',
      statusCode: 500,
    } satisfies WorkerScanOutput);
  } catch (err: unknown) {
    parentPort.postMessage({
      ok: false,
      code: 'SCAN_FAILED',
      message: err instanceof Error ? err.message : 'Scan failed inside worker.',
      statusCode: 400,
    } satisfies WorkerScanOutput);
  }
}

if (!isMainThread) {
  void runWorker();
}
