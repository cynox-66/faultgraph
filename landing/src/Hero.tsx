import { useEffect, useRef } from 'react';

/* ------------------------------------------------------------------ */
/* Silk: the folds are painted ONCE into a tiny canvas (no per-frame   */
/* work) and drift slowly through a compositor-only CSS transform.     */
/* ------------------------------------------------------------------ */
export function Silk() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const W = 288, H = 180;
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    const hash = (x: number, y: number) => {
      const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
      return s - Math.floor(s);
    };
    const noise = (x: number, y: number) => {
      const ix = Math.floor(x), iy = Math.floor(y);
      let fx = x - ix, fy = y - iy;
      fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
      const a = hash(ix, iy), b = hash(ix + 1, iy), c2 = hash(ix, iy + 1), d = hash(ix + 1, iy + 1);
      return a + (b - a) * fx + (c2 - a) * fy + (a - b - c2 + d) * fx * fy;
    };
    const fbm = (x: number, y: number) => {
      let v = 0, a = 0.5;
      for (let i = 0; i < 4; i++) { v += a * noise(x, y); x *= 2.03; y *= 2.03; a *= 0.55; }
      return v;
    };
    const smooth = (e0: number, e1: number, x: number) => {
      const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
      return t * t * (3 - 2 * t);
    };
    const run = () => {
      const img = ctx.createImageData(W, H);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const px = (x / W) * (W / H) * 3.0, py = (y / H) * 3.0;
          const warp = fbm(px, py);
          const f = fbm(px * 0.7 + warp * 0.9 + 4.1, py * 0.7 + warp * 0.5);
          const fold = Math.pow(smooth(0.26, 0.95, f), 2.1);
          const ridge = Math.pow(smooth(0.58, 0.98, f), 6) * 0.55;
          const dx = x / W - 0.5, dy = y / H - 0.42;
          const vig = 1 - Math.min(1, Math.sqrt(dx * dx + dy * dy) * 1.25);
          const k = (0.2 + 0.8 * vig) ;
          const i = (y * W + x) * 4;
          img.data[i] = Math.min(255, (109 * fold * 0.85 + 190 * ridge) * k);
          img.data[i + 1] = Math.min(255, (0 * fold + 18 * ridge) * k);
          img.data[i + 2] = Math.min(255, (26 * fold * 0.85 + 50 * ridge) * k);
          img.data[i + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      c.classList.add('ready');
    };
    const w = window as unknown as { requestIdleCallback?: (cb: () => void) => number };
    if (w.requestIdleCallback) w.requestIdleCallback(run); else setTimeout(run, 30);
  }, []);
  return <canvas ref={ref} className="silk" aria-hidden="true" />;
}

/* ------------------------------------------------------------------ */
/* ShatterWord: point-impact shatter, drawn on canvas.                 */
/* Own implementation from the documented behaviour (hover cracks,     */
/* click bursts only the pieces near the point, ring expands, reseals) */
/* No React Bits Pro code used.                                        */
/* Two static layers: the word (base) and the moving pieces (fx). Only */
/* the ~20 pieces inside radius R are redrawn, and the loop sleeps     */
/* when nothing moves.                                                 */
/* ------------------------------------------------------------------ */
type Pt = [number, number];
type Tri = { p: Pt[]; cx: number; cy: number; ink: boolean };
type Piece = { ci: number; t: Tri; ox: number; oy: number; rot: number; dist: number; delay: number; seed: number; dur: number };

const WORD = 'faultgraph';
const FLY = 0.5, TOTAL = 1;
const PAL = ['#ff3d6e', '#ff9f1c', '#ffd23f', '#2de2a6', '#35c7ff', '#9b8cff', '#ff5cf0'];

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const easeOut = (x: number) => 1 - Math.pow(1 - x, 3);
const easeInOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

export function ShatterWord() {
  const wrapRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const fxRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const wrap = wrapRef.current, base = baseRef.current, fx = fxRef.current;
    if (!wrap || !base || !fx) return;
    const bctx = base.getContext('2d')!, fctx = fx.getContext('2d')!;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    let W = 0, H = 0, dpr = 1, R = 100, HR = 135, tex: HTMLCanvasElement | null = null;
    let tris: Tri[] = [];
    let tints: HTMLCanvasElement[] = [];
    const heat = new Map<Tri, number>();
    let cur: Pt | null = null, tgt: Pt | null = null, hraf = 0, hsmooth = 0;
    let pieces: Piece[] = [];
    let active = new Set<Tri>();
    let raf = 0, t0 = 0, running = false, dead = false;

    const build = async () => {
      try { await document.fonts.load('800 200px "Bricolage Grotesque"'); } catch { /* fall back */ }
      if (dead) return;
      const cw = wrap.clientWidth;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      // size the word to the container width
      const probe = document.createElement('canvas').getContext('2d')!;
      probe.font = '800 200px "Bricolage Grotesque", "Geist", system-ui, sans-serif';
      (probe as unknown as { letterSpacing: string }).letterSpacing = '-10px';
      const m = probe.measureText(WORD);
      const fontPx = (200 * cw * 0.98) / m.width;
      W = cw; H = Math.round(fontPx * 1.08);
      for (const c of [base, fx]) {
        c.width = Math.round(W * dpr); c.height = Math.round(H * dpr);
        c.style.width = W + 'px'; c.style.height = H + 'px';
      }
      wrap.style.height = H + 'px';
      tex = document.createElement('canvas');
      tex.width = base.width; tex.height = base.height;
      const t = tex.getContext('2d')!;
      t.scale(dpr, dpr);
      t.font = `800 ${fontPx}px "Bricolage Grotesque", "Geist", system-ui, sans-serif`;
      (t as unknown as { letterSpacing: string }).letterSpacing = `${(-10 * fontPx) / 200}px`;
      t.textBaseline = 'alphabetic'; t.textAlign = 'center';
      const g = t.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, '#ffffff'); g.addColorStop(1, '#d9d9dc');
      t.fillStyle = g;
      t.fillText(WORD, W / 2, H * 0.78);
      tints = PAL.map((col) => {
        const c = document.createElement('canvas');
        c.width = Math.round(W); c.height = Math.round(H);
        const x = c.getContext('2d')!;
        x.drawImage(tex!, 0, 0, tex!.width, tex!.height, 0, 0, c.width, c.height);
        x.globalCompositeOperation = 'source-atop';
        x.fillStyle = col; x.fillRect(0, 0, c.width, c.height);
        return c;
      });

      // tessellate: jittered lattice, two triangles per cell, only cells holding ink
      const cell = Math.max(30, Math.min(W / (coarse ? 15 : 20), 58));
      R = Math.max(70, Math.min(W * 0.1, 120)); HR = R * 1.35;
      const cols = Math.ceil(W / cell) + 1, rows = Math.ceil(H / cell) + 1;
      const rnd = rng(20261205);
      const grid: Pt[][] = [];
      for (let r = 0; r <= rows; r++) {
        const row: Pt[] = [];
        for (let c = 0; c <= cols; c++) {
          row.push([c * cell + (rnd() - 0.5) * cell * 0.7, r * cell + (rnd() - 0.5) * cell * 0.7]);
        }
        grid.push(row);
      }
      const inkData = tex.getContext('2d')!.getImageData(0, 0, tex.width, tex.height).data;
      const hasInk = (x: number, y: number) => {
        const px = Math.round(x * dpr), py = Math.round(y * dpr);
        if (px < 0 || py < 0 || px >= tex!.width || py >= tex!.height) return false;
        return inkData[(py * tex!.width + px) * 4 + 3] > 40;
      };
      tris = [];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const a = grid[r][c], b = grid[r][c + 1], d = grid[r + 1][c], e = grid[r + 1][c + 1];
          for (const p of [[a, b, e], [a, e, d]] as Pt[][]) {
            const cx = (p[0][0] + p[1][0] + p[2][0]) / 3, cy = (p[0][1] + p[1][1] + p[2][1]) / 3;
            // sample centroid and the 3 points halfway to each vertex
            let ink = hasInk(cx, cy);
            if (!ink) for (const v of p) { if (hasInk((cx + v[0]) / 2, (cy + v[1]) / 2)) { ink = true; break; } }
            if (ink) tris.push({ p, cx, cy, ink });
          }
        }
      }
      pieces = []; active = new Set();
      drawBase();
      fctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fctx.clearRect(0, 0, W, H);
      wrap.classList.add('ready');
    };

    const drawBase = () => {
      bctx.setTransform(1, 0, 0, 1, 0, 0);
      bctx.globalCompositeOperation = 'source-over';
      bctx.clearRect(0, 0, base.width, base.height);
      if (tex) bctx.drawImage(tex, 0, 0);
    };

    const carve = (list: Tri[]) => {
      bctx.save();
      bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      bctx.globalCompositeOperation = 'destination-out';
      bctx.fillStyle = '#000';
      for (const t of list) {
        bctx.beginPath();
        // expand a hair so no ghost edge is left behind
        t.p.forEach((v, i) => {
          const x = t.cx + (v[0] - t.cx) * 1.06, y = t.cy + (v[1] - t.cy) * 1.06;
          if (i === 0) bctx.moveTo(x, y); else bctx.lineTo(x, y);
        });
        bctx.closePath(); bctx.fill();
      }
      bctx.restore();
    };

    const poly = (ctx: CanvasRenderingContext2D, t: Tri) => {
      ctx.beginPath();
      t.p.forEach((v, i) => (i === 0 ? ctx.moveTo(v[0], v[1]) : ctx.lineTo(v[0], v[1])));
      ctx.closePath();
    };

    const frame = (now: number) => {
      raf = 0;
      if (dead) return;
      const el = now - t0;
      fctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fctx.clearRect(0, 0, W, H);
      let live = 0;
      for (const p of pieces) {
        const dur = p.dur;
        const k = (el - p.delay) / dur;
        if (k >= 1) continue;
        live++;
        if (k < 0) {
          // not started yet: stays carved, nothing drawn (ring expands by delay)
          continue;
        }
        let off: number, rot: number, alpha: number;
        if (k < FLY) {
          const e = easeOut(k / FLY);
          off = e; rot = e; alpha = 1 - 0.55 * e;
        } else {
          const e = easeInOut((k - FLY) / (TOTAL - FLY));
          off = 1 - e; rot = 1 - e; alpha = 0.45 + 0.55 * e;
        }
        fctx.save();
        fctx.translate(p.t.cx + p.ox * off, p.t.cy + p.oy * off);
        fctx.rotate(p.rot * rot);
        fctx.translate(-p.t.cx, -p.t.cy);
        fctx.globalAlpha = alpha;
        poly(fctx, p.t);
        fctx.save();
        fctx.clip();
        fctx.drawImage(tex!, 0, 0, tex!.width, tex!.height, 0, 0, W, H);
        const glow = Math.sin(Math.min(1, k) * Math.PI);
        fctx.globalAlpha = alpha * (0.35 + 0.65 * glow);
        fctx.drawImage(tints[p.ci], 0, 0, tints[p.ci].width, tints[p.ci].height, 0, 0, W, H);
        fctx.restore();
        fctx.globalAlpha = Math.min(1, glow * 1.1);
        fctx.strokeStyle = PAL[p.ci];
        fctx.lineWidth = 1.5;
        poly(fctx, p.t);
        fctx.stroke();
        fctx.restore();
      }
      if (live > 0) {
        raf = requestAnimationFrame(frame);
      } else {
        pieces = []; active.clear(); running = false;
        drawBase();
        fctx.clearRect(0, 0, W, H);
      }
    };

    const burst = (x: number, y: number) => {
      if (!tex || reduce) return;
      const hit: Tri[] = [];
      for (const t of tris) {
        if (active.has(t)) continue;
        if (Math.hypot(t.cx - x, t.cy - y) < R) hit.push(t);
      }
      if (!hit.length) return;
      tgt = null; heat.clear();
      const r = rng((x * 7919 + y * 104729) | 0);
      if (!running) { t0 = performance.now(); }
      const start = performance.now() - t0;
      carve(hit);
      for (const t of hit) {
        const dx = t.cx - x, dy = t.cy - y, d = Math.hypot(dx, dy) || 1;
        const f = 1 - d / R; // pieces near the point fly farthest
        const mag = R * (0.35 + 1.1 * f * f) * (0.8 + 0.4 * r());
        pieces.push({
          t, ox: (dx / d) * mag, oy: (dy / d) * mag - 8 * f,
          rot: (r() - 0.5) * (1 + 5 * f), dist: d, seed: r(), ci: Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * PAL.length + r() * 1.2) % PAL.length,
          delay: start + d * 1.1, dur: 1400 + r() * 200,
        });
        active.add(t);
      }
      if (!running) { running = true; raf = requestAnimationFrame(frame); }
    };

    const local = (e: PointerEvent): Pt => {
      const r = wrap.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    const onDown = (e: PointerEvent) => { const p = local(e); burst(p[0], p[1]); };
    const hoverFrame = () => {
      hraf = 0;
      if (running || !tex) { return; }
      // ease the cursor toward the pointer so the glow trails smoothly
      if (tgt) {
        if (!cur) cur = [tgt[0], tgt[1]];
        cur[0] += (tgt[0] - cur[0]) * 0.45; cur[1] += (tgt[1] - cur[1]) * 0.45;
        for (const t of tris) {
          const d = Math.hypot(t.cx - cur[0], t.cy - cur[1]);
          if (d < HR) {
            const v = 1 - d / HR;
            const h = Math.min(1, v * 1.25);
            if ((heat.get(t) || 0) < h) heat.set(t, h);
          }
        }
      }
      fctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fctx.clearRect(0, 0, W, H);
      hsmooth++;
      for (const [t, h] of heat) {
        const ci = ((Math.floor(t.cx / 40) + Math.floor(t.cy / 40)) % PAL.length + PAL.length) % PAL.length;
        // lift the piece slightly toward its far side, tinted
        const dx = tgt && cur ? t.cx - cur[0] : 0, dy = tgt && cur ? t.cy - cur[1] : 0, dd = Math.hypot(dx, dy) || 1;
        const lift = h * 5;
        fctx.save();
        fctx.translate(dx / dd * lift, dy / dd * lift);
        poly(fctx, t);
        fctx.save(); fctx.clip();
        fctx.globalAlpha = Math.min(1, h * 1.1);
        fctx.drawImage(tints[ci], 0, 0, tints[ci].width, tints[ci].height, 0, 0, W, H);
        fctx.restore();
        fctx.globalAlpha = Math.min(1, h * 1.3);
        fctx.strokeStyle = PAL[ci]; fctx.lineWidth = 1.5;
        fctx.stroke();
        fctx.restore();
        const nh = h * (tgt ? 0.9 : 0.82);
        if (nh < 0.04) heat.delete(t); else heat.set(t, nh);
      }
      if (tgt || heat.size) hraf = requestAnimationFrame(hoverFrame);
      else { fctx.clearRect(0, 0, W, H); cur = null; }
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || running) return;
      tgt = local(e);
      if (!hraf) hraf = requestAnimationFrame(hoverFrame);
    };
    const onLeave = () => { tgt = null; };

    wrap.addEventListener('pointerdown', onDown);
    wrap.addEventListener('pointermove', onMove);
    wrap.addEventListener('pointerleave', onLeave);

    // pause drawing when the tab or the hero is hidden
    const io = new IntersectionObserver(([en]) => {
      if (!en.isIntersecting && raf) { cancelAnimationFrame(raf); raf = 0; running = false; pieces = []; active.clear(); drawBase(); fctx.clearRect(0, 0, W, H); }
    });
    io.observe(wrap);

    let rt = 0, lastW = 0;
    const ro = new ResizeObserver(() => {
      const w = wrap.clientWidth;
      if (Math.abs(w - lastW) < 2) return;
      lastW = w;
      clearTimeout(rt);
      rt = window.setTimeout(() => { void build(); }, 120);
    });
    ro.observe(wrap);
    void build();

    return () => {
      dead = true;
      cancelAnimationFrame(raf); cancelAnimationFrame(hraf);
      wrap.removeEventListener('pointerdown', onDown);
      wrap.removeEventListener('pointermove', onMove);
      wrap.removeEventListener('pointerleave', onLeave);
      io.disconnect(); ro.disconnect(); clearTimeout(rt);
    };
  }, []);

  return (
    <div ref={wrapRef} className="shatter" role="img" aria-label="faultgraph">
      <h1 className="sr-only">faultgraph</h1>
      <canvas ref={baseRef} className="sh-base" aria-hidden="true" />
      <canvas ref={fxRef} className="sh-fx" aria-hidden="true" />
    </div>
  );
}
