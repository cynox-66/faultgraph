import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookNote, hookOutput, parseHookPayload } from '../src/code/hook.js';
import { runHookCommand } from '../src/code/hookMain.js';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  // Older than the graph's scanned_at, so the hook does not report it as stale.
  const old = new Date('2026-12-16T00:00:00.000Z');
  fs.utimesSync(full, old, old);
}

/** A graph shaped exactly as `scan` writes it, small enough to read in a test. */
function makeGraph(root: string): string {
  const graph = {
    schema: 'faultline.codegraph/1',
    graph_id: 'cg-000000000000',
    root_label: 'demo',
    scanned_at: '2026-12-17T00:00:00.000Z',
    files: [
      { id: 'src/lib.ts', ext: '.ts', bytes: 10, lines: 1, parse_errors: 0, digest: 'aaaaaaaaaaaaaaaa' },
      { id: 'src/a.ts', ext: '.ts', bytes: 10, lines: 1, parse_errors: 0, digest: 'bbbbbbbbbbbbbbbb' },
      { id: 'src/b.ts', ext: '.ts', bytes: 10, lines: 1, parse_errors: 0, digest: 'cccccccccccccccc' },
      { id: 'src/lonely.ts', ext: '.ts', bytes: 10, lines: 1, parse_errors: 0, digest: 'dddddddddddddddd' },
    ],
    edges: [
      { from: 'src/a.ts', to: 'src/lib.ts', kind: 'import', type_only: false, line: 1 },
      { from: 'src/b.ts', to: 'src/lib.ts', kind: 'import', type_only: false, line: 1 },
    ],
    unresolved: [],
    stats: { files: 4, edges: 2, unresolved: 0, truncated: false },
  };
  const graphPath = path.join(root, 'codegraph.json');
  fs.writeFileSync(graphPath, JSON.stringify(graph), 'utf8');
  return graphPath;
}

async function capture(argv: string[]): Promise<string> {
  const chunks: string[] = [];
  const stream = process.stdout as unknown as { write: (chunk: string) => boolean };
  const original = stream.write.bind(process.stdout);
  stream.write = (chunk: string): boolean => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const code = await runHookCommand(argv);
    assert.equal(code, 0);
    return chunks.join('');
  } finally {
    stream.write = original;
  }
}

describe('PostToolUse hook', () => {
  it('reads a real tool-call payload and emits the harness output shape with the importers of the edited file', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faultgraph-hook-'));
    tempDirs.push(root);
    const graphPath = makeGraph(root);
    for (const rel of ['src/lib.ts', 'src/a.ts', 'src/b.ts', 'src/lonely.ts']) write(root, rel, 'export const x = 1;\n');
    const payloadPath = path.join(root, 'payload.json');
    fs.writeFileSync(
      payloadPath,
      JSON.stringify({
        tool_name: 'write_to_file',
        tool_input: { file_path: 'src/lib.ts', content: 'export const x = 2;' },
        tool_response: { ok: true },
      }),
      'utf8'
    );

    const out = await capture(['--graph', graphPath, '--root', root, '--payload-file', payloadPath]);
    assert.notEqual(out.trim(), '');
    const parsed = JSON.parse(out) as {
      overwriteResult: string;
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    assert.match(parsed.overwriteResult, /2 file\(s\) import src\/lib\.ts/);
    assert.match(parsed.overwriteResult, /src\/a\.ts/);
    assert.match(parsed.overwriteResult, /src\/b\.ts/);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.equal(parsed.hookSpecificOutput.additionalContext, parsed.overwriteResult);
  });

  it('stays silent for a read, for a file nobody imports, and for a file the graph does not know', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faultgraph-hook-'));
    tempDirs.push(root);
    const graphPath = makeGraph(root);
    for (const rel of ['src/lib.ts', 'src/lonely.ts']) write(root, rel, 'export const x = 1;\n');

    const run = async (payload: unknown): Promise<string> => {
      const payloadPath = path.join(root, `p-${Math.random().toString(16).slice(2)}.json`);
      fs.writeFileSync(payloadPath, JSON.stringify(payload), 'utf8');
      return capture(['--graph', graphPath, '--root', root, '--payload-file', payloadPath]);
    };

    assert.equal(await run({ tool_name: 'read_file', tool_input: { file_path: 'src/lib.ts' } }), '');
    assert.equal(await run({ tool_name: 'write_to_file', tool_input: { file_path: 'src/lonely.ts' } }), '');
    assert.equal(await run({ tool_name: 'write_to_file', tool_input: { file_path: 'src/not-in-graph.ts' } }), '');
  });

  it('parses the payload shapes the harnesses actually send, and emits nothing when there is nothing to say', () => {
    const antigravity = parseHookPayload(
      JSON.stringify({ tool_name: 'edit_file', tool_input: { path: '/repo/src/a.ts' } })
    );
    assert.equal(antigravity?.tool, 'edit_file');
    assert.deepEqual(antigravity?.files, ['/repo/src/a.ts']);

    const claude = parseHookPayload(
      JSON.stringify({ toolName: 'Edit', toolInput: { file_path: '/repo/src/b.ts', old_string: 'a', new_string: 'b' } })
    );
    assert.equal(claude?.tool, 'edit');
    assert.deepEqual(claude?.files, ['/repo/src/b.ts']);

    assert.equal(parseHookPayload('not json'), null);
    assert.equal(hookOutput(null), null);
    assert.equal(hookNote({ fileId: 'src/a.ts', importers: [], unresolved: 0, missing: false, stale: false }), null);
    assert.match(
      hookNote({ fileId: 'src/a.ts', importers: ['src/b.ts'], unresolved: 12, missing: false, stale: true }) ?? '',
      /did not resolve[\s\S]*scanned before that edit/
    );
  });
});
