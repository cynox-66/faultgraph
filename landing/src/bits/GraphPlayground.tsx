import { useRef, useState } from 'react';

/* ------------------------------------------------------------------ */
/* GraphPlayground: a live, local sketch of the codebase map.           */
/* Hardcoded nodes and edges, no data, no network: drag nodes around,   */
/* hover to trace import edges, cycle paths glow burgundy.              */
/* ------------------------------------------------------------------ */

type NodeDef = { id: string; label: string; sub: string; x: number; y: number };

const NODES: NodeDef[] = [
  { id: 'app', label: 'app.tsx', sub: '4 imports', x: 110, y: 70 },
  { id: 'users', label: 'api/users.ts', sub: '3 imports', x: 420, y: 40 },
  { id: 'orders', label: 'api/orders.ts', sub: '2 imports', x: 690, y: 90 },
  { id: 'auth', label: 'auth/session.ts', sub: '2 imports', x: 350, y: 210 },
  { id: 'db', label: 'db/client.ts', sub: '1 import', x: 610, y: 260 },
  { id: 'table', label: 'ui/table.tsx', sub: '1 import', x: 120, y: 300 },
  { id: 'format', label: 'utils/format.ts', sub: '0 imports', x: 380, y: 400 },
  { id: 'jobs', label: 'worker/jobs.ts', sub: '1 import', x: 700, y: 420 },
  { id: 'parser', label: 'lib/parser.ts', sub: '1 import', x: 120, y: 440 },
];

const EDGES: [string, string][] = [
  ['app', 'users'],
  ['app', 'table'],
  ['users', 'auth'],
  ['auth', 'db'],
  ['db', 'users'], // cycle: users -> auth -> db -> users
  ['orders', 'db'],
  ['orders', 'format'],
  ['table', 'format'],
  ['jobs', 'parser'],
  ['parser', 'db'],
];

const CYCLE = new Set(['users>auth', 'auth>db', 'db>users']);

const NW = 168;
const NH = 46;

export default function GraphPlayground() {
  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<{ id: string; dx: number; dy: number } | null>(null);
  const [pos, setPos] = useState<Record<string, { x: number; y: number }>>(() =>
    Object.fromEntries(NODES.map((n) => [n.id, { x: n.x, y: n.y }])),
  );
  const [hover, setHover] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>('format');
  const moved = useRef(false);
  // everything that reaches `sel` through imports: what a change to it can break
  const deps = new Set<string>();
  if (sel) {
    const stack = [sel];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const [a, b] of EDGES) if (b === cur && !deps.has(a) && a !== sel) { deps.add(a); stack.push(a); }
    }
  }

  const toSvg = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return null;
    const r = svg.getBoundingClientRect();
    return { x: ((clientX - r.left) / r.width) * 920, y: ((clientY - r.top) / r.height) * 540 };
  };

  const onDown = (id: string) => (e: React.PointerEvent<SVGGElement>) => {
    const p = toSvg(e.clientX, e.clientY);
    if (!p) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    moved.current = false;
    dragRef.current = { id, dx: p.x - pos[id].x, dy: p.y - pos[id].y };
  };
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const p = toSvg(e.clientX, e.clientY);
    if (!p) return;
    moved.current = true;
    const x = Math.min(920 - NW - 8, Math.max(8, p.x - d.dx));
    const y = Math.min(540 - NH - 8, Math.max(8, p.y - d.dy));
    setPos((prev) => ({ ...prev, [d.id]: { x, y } }));
  };
  const onUp = () => {
    const d = dragRef.current;
    dragRef.current = null;
    if (d && !moved.current) setSel((cur) => (cur === d.id ? null : d.id));
  };

  const neighbors = new Set<string>();
  if (hover) {
    neighbors.add(hover);
    for (const [a, b] of EDGES) {
      if (a === hover) neighbors.add(b);
      if (b === hover) neighbors.add(a);
    }
  }

  const center = (id: string) => ({ cx: pos[id].x + NW / 2, cy: pos[id].y + NH / 2 });

  return (
    <svg
      ref={svgRef}
      className="gp"
      viewBox="0 0 920 540"
      role="img"
      aria-label="Interactive sketch of a codebase import graph. Drag the file nodes, click one to light everything that depends on it."
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      {EDGES.map(([a, b]) => {
        const { cx: x1, cy: y1 } = center(a);
        const { cx: x2, cy: y2 } = center(b);
        const active = hover === a || hover === b;
        const dim = hover && !active;
        const cyc = CYCLE.has(`${a}>${b}`);
        const dep = !!sel && (deps.has(a) || a === sel) && (deps.has(b) || b === sel);
        const mx = (x1 + x2) / 2;
        return (
          <path
            key={`${a}>${b}`}
            className={`gp-edge${cyc ? ' cyc' : ''}${active ? ' active' : ''}${dim ? ' dim' : ''}${dep ? ' dep' : ''}`}
            d={`M ${x1} ${y1} Q ${mx} ${(y1 + y2) / 2 - 24} ${x2} ${y2}`}
          />
        );
      })}
      {NODES.map((n) => {
        const p = pos[n.id];
        const dim = hover && !neighbors.has(n.id);
        const hot = hover === n.id;
        return (
          <g
            key={n.id}
            className={`gp-node${dim ? ' dim' : ''}${hot ? ' hot' : ''}${n.id === sel ? ' sel' : ''}${deps.has(n.id) ? ' dep' : ''}`}
            transform={`translate(${p.x}, ${p.y})`}
            onPointerDown={onDown(n.id)}
            onPointerEnter={() => setHover(n.id)}
            onPointerLeave={() => setHover((h) => (h === n.id ? null : h))}
          >
            <rect width={NW} height={NH} rx={12} />
            <circle className="gp-dot" cx={18} cy={NH / 2} r={3.5} />
            <text className="gp-label" x={32} y={20}>{n.label}</text>
            <text className="gp-sub" x={32} y={36}>{n.sub}</text>
          </g>
        );
      })}
    </svg>
  );
}
