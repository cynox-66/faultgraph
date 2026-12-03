import type { CodeGraph } from '../code/types.js';
import type { Snapshot } from '../types.js';

export type MapKind = 'service' | 'code';

export interface MapSource {
  origin: 'built-in' | 'upload' | 'host' | 'server';
  label: string;
  loadedAt: string; // ISO-8601
  fileName?: string;
}

export interface ServiceMapSession {
  kind: 'service';
  id: string; // snapshot_id
  source: MapSource;
  snapshot: Snapshot;
}

export interface CodeMapSession {
  kind: 'code';
  id: string; // graph_id
  source: MapSource;
  graph: CodeGraph;
}

export type MapSession = ServiceMapSession | CodeMapSession;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/**
 * Pure TypeScript synchronous SHA-256 over UTF-8 (browser-safe, zero node:crypto imports).
 */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hi, false);
  view.setUint32(paddedLen - 4, lo, false);

  const h = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  let out = '';
  for (let i = 0; i < 8; i++) {
    out += h[i].toString(16).padStart(8, '0');
  }
  return out;
}

export function computeSnapshotFingerprint(snapshot: Snapshot): string {
  return sha256Hex(JSON.stringify(snapshot));
}

export function createBuiltInServiceSession(
  snapshot: Snapshot,
  loadedAt = new Date().toISOString()
): ServiceMapSession {
  return {
    kind: 'service',
    id: snapshot.snapshot_id,
    source: {
      origin: 'built-in',
      label: 'Built-in practice map',
      loadedAt,
    },
    snapshot,
  };
}

export function createUploadedServiceSession(
  snapshot: Snapshot,
  fileName: string,
  loadedAt = new Date().toISOString()
): ServiceMapSession {
  return {
    kind: 'service',
    id: snapshot.snapshot_id,
    source: {
      origin: 'upload',
      label: `Uploaded: ${fileName}`,
      loadedAt,
      fileName,
    },
    snapshot,
  };
}

export function createBuiltInCodeSession(
  graph: CodeGraph,
  loadedAt = new Date().toISOString()
): CodeMapSession {
  return {
    kind: 'code',
    id: graph.graph_id,
    source: {
      origin: 'built-in',
      label: 'Sample TypeScript project (built-in)',
      loadedAt,
    },
    graph,
  };
}

export const INCOMPLETE_SCAN_PREFIX = 'INCOMPLETE SCAN: ';

export function hasIncompleteScanNotice(graph: CodeGraph): boolean {
  return graph.warnings.some((w) => w.startsWith(INCOMPLETE_SCAN_PREFIX));
}

export function createUploadedCodeSession(
  graph: CodeGraph,
  fileName: string,
  loadedAt = new Date().toISOString()
): CodeMapSession {
  return {
    kind: 'code',
    id: graph.graph_id,
    source: {
      origin: 'upload',
      label: `Uploaded: ${fileName}`,
      loadedAt,
      fileName,
    },
    graph,
  };
}

export function createServerCodeSession(
  graph: CodeGraph,
  label: string,
  loadedAt = new Date().toISOString()
): CodeMapSession {
  return {
    kind: 'code',
    id: graph.graph_id,
    source: {
      origin: 'server',
      label,
      loadedAt,
    },
    graph,
  };
}

export function formatMapHeaderChip(
  session: MapSession,
  formatTime: (iso: string) => string = (iso) => {
    const dt = new Date(iso);
    return Number.isNaN(dt.getTime()) ? iso : dt.toLocaleTimeString();
  }
): string {
  if (session.kind === 'code') {
    const isFixedSample =
      session.source.origin === 'built-in' &&
      session.graph.scanned_at === '1970-01-01T00:00:00.000Z';
    const ref = session.graph.source.ref;
    const commit = session.graph.source.commit;
    let refPart = '';
    if (ref && commit) {
      const shortCommit = commit.slice(0, 7);
      refPart = ref === commit || ref.startsWith(shortCommit)
        ? ` | ${shortCommit}`
        : ` | ${ref} (${shortCommit})`;
    } else if (commit) {
      refPart = ` | ${commit.slice(0, 7)}`;
    } else if (ref) {
      refPart = ` | ${ref}`;
    }
    const scannedPart = isFixedSample
      ? 'Scanned (fixed sample date)'
      : `Scanned ${formatTime(session.graph.scanned_at)}`;
    return `Map: ${session.source.label}${refPart} | ${session.id} | ${scannedPart}`;
  }
  const idPart = session.source.origin === 'built-in' ? 'built-in sample' : session.id;
  return `Map: ${session.source.label} | ${idPart} | loaded ${formatTime(session.source.loadedAt)}`;
}

/**
 * Keeps built-in CH009 brief text byte-identical, while tagging any copied/exported
 * text for non-built-in maps with its provenance line.
 */
export function formatExportTextWithMap(
  text: string,
  session: ServiceMapSession,
  preserveBuiltInExact = true
): string {
  if (preserveBuiltInExact && session.source.origin === 'built-in') {
    return text;
  }
  return `MAP: ${session.id} (${session.source.label})\n${text}`;
}

/**
 * Tags copied or exported codebase text with its graph_id and source label
 * (including built-in sample, since there is no byte-exact fixture constraint).
 */
export function formatCodeExportText(text: string, session: CodeMapSession): string {
  return `MAP: ${session.id} (${session.source.label})\n${text}`;
}
