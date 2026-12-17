/**
 * The PostToolUse hook: the blast radius of the edit an agent just made.
 *
 * An agent harness calls this after every tool call and hands it the call on
 * stdin. The answer has to be cheap and it has to be quiet: a hook that adds a
 * second to every tool call is worse than no hook, and a hook that speaks when
 * it has nothing to say trains the agent to ignore it.
 *
 * So this module does three things and nothing else: work out whether a write
 * touched a file, look that file up in a graph that already exists, and say who
 * imports it. It never scans, never resolves, never runs a process and never
 * opens a socket. If the graph is missing or older than the file, it says so in
 * one line instead of scanning behind the user's back.
 *
 * Vocabulary is the product's: a file that importers point at is a proven
 * break if it is gone, and here it is always "these files import what you just
 * changed". Anything the graph could not resolve is stated as a limit, never
 * folded into silence.
 */

export interface HookPayload {
  /** Tool name, however the harness names it. */
  tool: string;
  /** Repository-relative or absolute paths the call wrote. */
  files: string[];
}

/** Tool names that write, across the harnesses this knows about. */
const WRITE_TOOLS = new Set<string>([
  'write',
  'write_to_file',
  'edit',
  'edit_file',
  'multiedit',
  'multi_edit',
  'replace',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'createfile',
  'apply_patch',
  'applypatch',
  'str_replace_editor',
  'notebook_edit',
  'writefile',
]);

const FILE_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target_file',
  'targetFile',
  'absolute_path',
  'file',
  'filename',
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function collectFiles(node: unknown, out: string[], depth: number): void {
  if (depth > 4 || out.length >= 20) return;
  const record = asRecord(node);
  if (record) {
    for (const key of FILE_KEYS) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) out.push(value.trim());
    }
    for (const value of Object.values(record)) {
      if (typeof value === 'object' && value !== null) collectFiles(value, out, depth + 1);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectFiles(item, out, depth + 1);
  }
}

/**
 * Reads a hook payload without assuming one harness's field names.
 *
 * Antigravity, Claude Code and Cursor all pass the tool name and the tool input,
 * but they disagree on the keys (`tool_name` / `toolName` / `tool`, and the input
 * under `tool_input` / `toolInput` / `input`). Rather than pick a winner, the
 * parser looks for the shapes and ignores everything else.
 */
export function parseHookPayload(raw: string): HookPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (!record) return null;

  const toolCandidate = record.tool_name ?? record.toolName ?? record.tool ?? record.name;
  const tool = typeof toolCandidate === 'string' ? toolCandidate.toLowerCase() : '';

  const input = record.tool_input ?? record.toolInput ?? record.input ?? record.arguments ?? record.args;
  const files: string[] = [];
  collectFiles(input, files, 0);
  // A patch tool names the file inside its text rather than a field.
  const patch = asRecord(input)?.patch ?? asRecord(input)?.diff ?? asRecord(input)?.content;
  if (files.length === 0 && typeof patch === 'string') {
    const match = /^\+\+\+\s+(?:b\/)?(.+)$/m.exec(patch) ?? /^\*\*\* Update File:\s*(.+)$/m.exec(patch);
    if (match?.[1]) files.push(match[1].trim());
  }

  return { tool, files: [...new Set(files)] };
}

/** True when this tool call wrote a file, so the hook has anything to say. */
export function isWriteTool(tool: string): boolean {
  if (WRITE_TOOLS.has(tool)) return true;
  // `mcp__x__write_file`, `NotebookEdit` and friends.
  const tail = tool.split('__').pop() ?? tool;
  return WRITE_TOOLS.has(tail.toLowerCase());
}

export interface HookNoteInput {
  fileId: string;
  /** Files that import the changed file directly. */
  importers: string[];
  /** How many imports in the graph did not resolve at all. */
  unresolved: number;
  /** True when the changed file is not in the graph. */
  missing: boolean;
  /** True when the graph was scanned before the file's last write. */
  stale: boolean;
}

export const HOOK_MAX_IMPORTERS = 5;

/**
 * One short note, or null when there is nothing worth an agent's attention.
 *
 * Silence is the default: a file nobody imports, a graph that does not contain
 * the file, and a call that did not write are all "say nothing". The token
 * budget in the research is 400 for the whole payload; this stays far under it.
 */
export function hookNote(input: HookNoteInput): string | null {
  if (input.missing) return null;
  if (input.importers.length === 0 && !input.stale) return null;

  const lines: string[] = [];
  if (input.importers.length > 0) {
    const shown = input.importers.slice(0, HOOK_MAX_IMPORTERS);
    const more = input.importers.length - shown.length;
    lines.push(
      `faultgraph: ${input.importers.length} file(s) import ${input.fileId}, the file you just changed:`
    );
    for (const importer of shown) lines.push(`- ${importer}`);
    if (more > 0) {
      lines.push(`- ... and ${more} more (faultgraph reach <graph> ${input.fileId})`);
    }
    if (input.unresolved > 0) {
      lines.push(
        `${input.unresolved} import(s) in this repository did not resolve, so a consumer can hide there. This is not a clean bill of health.`
      );
    }
  }
  if (input.stale) {
    lines.push(
      `faultgraph: this graph was scanned before that edit, so the answer above may be out of date. Re-scan to refresh it.`
    );
  }
  return lines.join('\n');
}

/**
 * The JSON a harness reads back.
 *
 * Antigravity's PostToolUse reads `overwriteResult` to replace what the agent
 * sees; Claude Code reads `hookSpecificOutput.additionalContext`. Both keys are
 * emitted with the same text, and a harness that reads neither ignores the
 * object. `null` means say nothing at all: no output, exit 0.
 */
export function hookOutput(note: string | null): string | null {
  if (note === null) return null;
  return JSON.stringify({
    overwriteResult: note,
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: note,
    },
  });
}
