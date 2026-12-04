import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import GraphPlayground from './bits/GraphPlayground';

/* ------------------------------------------------------------------ */
/* Matte silk background: hand-written WebGL folds, black -> burgundy  */
/* (aesthetic lineage: React Bits "Silk", MIT + Commons Clause; this   */
/*  shader is our own implementation, no copied code)                  */
/* ------------------------------------------------------------------ */
const VERT = `
attribute vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }
`;
const FRAG = `
precision highp float;
uniform vec2 u_res;
uniform float u_time;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { v += a * noise(p); p *= 2.03; a *= 0.55; }
  return v;
}
void main() {
  vec2 uv = gl_FragCoord.xy / u_res.xy;
  vec2 p = uv; p.x *= u_res.x / u_res.y;
  float t = u_time * 0.045;
  float warp = fbm(p * 3.0 - vec2(t * 0.7, t * 0.4));
  float f = fbm(p * 2.1 + vec2(t, -t * 0.55) + warp * 0.85);
  float fold = pow(smoothstep(0.24, 0.95, f), 2.1);
  float sheen = pow(smoothstep(0.5, 0.98, f), 5.0) * 0.5;
  float ridge = pow(smoothstep(0.58, 0.985, f), 7.0) * 0.5;
  vec3 burgundy = vec3(0.427, 0.0, 0.102);
  vec3 ember = vec3(0.72, 0.11, 0.24);
  vec3 col = burgundy * fold * 0.8 + burgundy * sheen + ember * ridge;
  float vig = smoothstep(1.25, 0.35, distance(uv, vec2(0.5, 0.42)));
  col *= mix(0.55, 1.0, vig);
  gl_FragColor = vec4(col, 1.0);
}
`;

function Silk() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const gl = canvas.getContext('webgl', { antialias: false, alpha: false });
    if (!gl) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src); gl.compileShader(s);
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog); gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const uRes = gl.getUniformLocation(prog, 'u_res');
    const uTime = gl.getUniformLocation(prog, 'u_time');

    let raf = 0;
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const w = canvas.clientWidth * dpr, h = canvas.clientHeight * dpr;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w; canvas.height = h;
        gl.viewport(0, 0, w, h);
      }
    };
    const frame = (t: number) => {
      resize();
      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform1f(uTime, t / 1000);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!reduce) raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);
  return <canvas ref={ref} className="silk" aria-hidden="true" />;
}

/* ------------------------------------------------------------------ */
/* Animated logotype: original "shatter type" recreation.               */
/* Hand-written from the public demo's documented behavior (shards      */
/* assemble, crack under the cursor, shatter on click) - no React Bits  */
/* Pro source used. The word is cut into a jittered triangular          */
/* tessellation; every shard renders the same glyph run clipped to its  */
/* triangle, so cracks read as real fractures through the letters.      */
/* ------------------------------------------------------------------ */
type Pt = [number, number];
type Shard = { path: string; cx: number; cy: number; seed: number };

const FONT_PX = 200;
const SHARD_GAP = 0.7; // svg units pulled toward centroid -> hairline fracture

// Fine tessellation: shards must be much smaller than a letter stroke so a
// click reads as a clean round crater cutting through parts of letters,
// never as whole letters or chunks breaking off.
const CELL_W = FONT_PX * 0.16;
const CELL_H = FONT_PX * 0.135;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function tessellate(x0: number, y0: number, w: number, h: number): Shard[] {
  const cellW = CELL_W;
  const cellH = CELL_H;
  const cols = Math.max(4, Math.round(w / cellW));
  const rows = Math.max(3, Math.round(h / cellH));
  const rnd = mulberry32(20261204);
  const grid: Pt[][] = [];
  for (let r = 0; r <= rows; r++) {
    const row: Pt[] = [];
    for (let c = 0; c <= cols; c++) {
      let x = x0 + (c / cols) * w;
      let y = y0 + (r / rows) * h;
      if (c > 0 && c < cols) x += (rnd() - 0.5) * cellW * 0.66;
      if (r > 0 && r < rows) y += (rnd() - 0.5) * cellH * 0.66;
      row.push([x, y]);
    }
    grid.push(row);
  }
  const fmt = (v: number) => Math.round(v * 10) / 10;
  const shrink = (pts: Pt[]): Pt[] => {
    const cx = (pts[0][0] + pts[1][0] + pts[2][0]) / 3;
    const cy = (pts[0][1] + pts[1][1] + pts[2][1]) / 3;
    return pts.map(([x, y]) => {
      const dx = x - cx, dy = y - cy;
      const len = Math.hypot(dx, dy) || 1;
      return [x - (dx / len) * SHARD_GAP, y - (dy / len) * SHARD_GAP] as Pt;
    });
  };
  const shards: Shard[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = grid[r][c], b = grid[r][c + 1], d = grid[r + 1][c], e = grid[r + 1][c + 1];
      const tris: Pt[][] = (r + c) % 2 === 0 ? [[a, b, e], [a, e, d]] : [[a, b, d], [b, e, d]];
      for (const t of tris) {
        const s = shrink(t);
        shards.push({
          path: `${fmt(s[0][0])},${fmt(s[0][1])} ${fmt(s[1][0])},${fmt(s[1][1])} ${fmt(s[2][0])},${fmt(s[2][1])}`,
          cx: (t[0][0] + t[1][0] + t[2][0]) / 3,
          cy: (t[0][1] + t[1][1] + t[2][1]) / 3,
          seed: rnd(),
        });
      }
    }
  }
  return shards;
}

type Geom = { vb: [number, number, number, number]; shards: Shard[] };

function Logotype() {
  const word = 'faultgraph';
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const measureRef = useRef<SVGTextElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const shardRefs = useRef<(SVGGElement | null)[]>([]);
  const edgeRefs = useRef<(SVGPolygonElement | null)[]>([]);
  const pushedRef = useRef<boolean[]>([]);
  const stateRef = useRef<'idle' | 'intro' | 'burst'>('intro');
  const rafRef = useRef(0);
  const pointerRef = useRef<Pt | null>(null);
  const reducedRef = useRef(false);
  const timersRef = useRef<number[]>([]);
  const [geom, setGeom] = useState<Geom | null>(null);

  useEffect(() => {
    reducedRef.current = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let alive = true;
    const build = () => {
      const t = measureRef.current;
      if (!t || !alive) return;
      if (reducedRef.current) return; // static wordmark, no shards
      const bb = t.getBBox();
      const pad = FONT_PX * 0.24;
      const vb: [number, number, number, number] = [
        bb.x - pad, bb.y - pad, bb.width + pad * 2, bb.height + pad * 2,
      ];
      setGeom({ vb, shards: tessellate(vb[0], vb[1], vb[2], vb[3]) });
    };
    if (document.fonts?.ready) document.fonts.ready.then(build);
    else build();
    return () => {
      alive = false;
      cancelAnimationFrame(rafRef.current);
      timersRef.current.forEach((t) => window.clearTimeout(t));
    };
  }, []);

  const toSvgPoint = (e: { clientX: number; clientY: number }): Pt | null => {
    const svg = svgRef.current;
    if (!svg || !geom) return null;
    const rect = svg.getBoundingClientRect();
    const [vx, vy, vw, vh] = geom.vb;
    const scale = Math.min(rect.width / vw, rect.height / vh);
    const ox = (rect.width - vw * scale) / 2;
    const oy = (rect.height - vh * scale) / 2;
    return [vx + (e.clientX - rect.left - ox) / scale, vy + (e.clientY - rect.top - oy) / scale];
  };

  // Intro: shards fly in from a radial scatter and settle into the glyph.
  useLayoutEffect(() => {
    if (!geom || reducedRef.current) return;
    const gs = shardRefs.current;
    const [vx, vy, vw, vh] = geom.vb;
    const ccx = vx + vw / 2, ccy = vy + vh / 2;
    const minCx = Math.min(...geom.shards.map((s) => s.cx));
    const maxCx = Math.max(...geom.shards.map((s) => s.cx));
    gs.forEach((g, i) => {
      if (!g) return;
      const s = geom.shards[i];
      const dx = s.cx - ccx, dy = s.cy - ccy;
      const len = Math.hypot(dx, dy) || 1;
      const mag = FONT_PX * (0.4 + s.seed * 0.8);
      g.style.transition = 'none';
      g.style.opacity = '0';
      g.style.transform = `translate(${(dx / len) * mag}px, ${(dy / len) * mag - FONT_PX * 0.18}px) rotate(${(s.seed - 0.5) * 170}deg)`;
    });
    void svgRef.current?.getBoundingClientRect(); // commit start state
    gs.forEach((g, i) => {
      if (!g) return;
      const s = geom.shards[i];
      const sweep = ((s.cx - minCx) / (maxCx - minCx || 1)) * 430;
      g.style.transition = `transform 760ms cubic-bezier(0.22, 1.22, 0.36, 1) ${sweep}ms, opacity 520ms ease ${sweep}ms`;
      g.style.opacity = '1';
      g.style.transform = 'translate(0px, 0px) rotate(0deg)';
    });
    stateRef.current = 'intro';
    timersRef.current.push(window.setTimeout(() => { stateRef.current = 'idle'; }, 1350));
  }, [geom]);

  // Crack under the cursor: nearby shards shift apart and glow burgundy.
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (stateRef.current !== 'idle' || !geom) return;
    const p = toSvgPoint(e);
    if (!p) return;
    pointerRef.current = p;
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const pt = pointerRef.current;
      if (!pt || !geom || stateRef.current !== 'idle') return;
      const R = FONT_PX * 0.55;
      geom.shards.forEach((s, i) => {
        const g = shardRefs.current[i];
        if (!g) return;
        const dx = s.cx - pt[0], dy = s.cy - pt[1];
        const d = Math.hypot(dx, dy);
        const edge = edgeRefs.current[i];
        if (d < R) {
          const f = Math.pow(1 - d / R, 1.5);
          const mag = f * FONT_PX * 0.055;
          g.style.transition = 'transform 170ms ease-out';
          g.style.transform = `translate(${(dx / (d || 1)) * mag}px, ${(dy / (d || 1)) * mag}px) rotate(${(s.seed - 0.5) * f * 16}deg)`;
          if (edge) { edge.style.transition = 'opacity 170ms ease-out'; edge.style.opacity = String(f * 0.65); }
          pushedRef.current[i] = true;
        } else if (pushedRef.current[i]) {
          g.style.transition = 'transform 640ms cubic-bezier(0.2, 0.9, 0.25, 1.35)';
          g.style.transform = 'translate(0px, 0px) rotate(0deg)';
          if (edge) { edge.style.transition = 'opacity 420ms ease'; edge.style.opacity = '0'; }
          pushedRef.current[i] = false;
        }
      });
    });
  };

  const onLeave = () => {
    pointerRef.current = null;
    if (!geom) return;
    geom.shards.forEach((_, i) => {
      if (!pushedRef.current[i]) return;
      const g = shardRefs.current[i];
      const edge = edgeRefs.current[i];
      if (g) {
        g.style.transition = 'transform 640ms cubic-bezier(0.2, 0.9, 0.25, 1.35)';
        g.style.transform = 'translate(0px, 0px) rotate(0deg)';
      }
      if (edge) { edge.style.transition = 'opacity 420ms ease'; edge.style.opacity = '0'; }
      pushedRef.current[i] = false;
    });
  };

  // Shatter on click: only shards near the click point blow out,     //
  // radially from the click with a burgundy flash on some pieces;    //
  // the rest of the word never moves. Burst shards then spring back. //
  const onBurst = (e: React.MouseEvent<SVGSVGElement>) => {
    if (stateRef.current !== 'idle' || !geom) return;
    const p = toSvgPoint(e) ?? [geom.vb[0] + geom.vb[2] / 2, geom.vb[1] + geom.vb[3] / 2];
    stateRef.current = 'burst';
    const R = FONT_PX * 0.9; // local blast: ~2 letters around the click
    const flying: number[] = [];
    geom.shards.forEach((s, i) => {
      const g = shardRefs.current[i];
      if (!g) return;
      const edge = edgeRefs.current[i];
      const dx = s.cx - p[0], dy = s.cy - p[1];
      const d = Math.hypot(dx, dy) || 1;
      if (d >= R) {
        // outside the blast: settle any hover displacement, never fly
        if (pushedRef.current[i]) {
          g.style.transition = 'transform 640ms cubic-bezier(0.2, 0.9, 0.25, 1.35)';
          g.style.transform = 'translate(0px, 0px) rotate(0deg)';
          if (edge) { edge.style.transition = 'opacity 420ms ease'; edge.style.opacity = '0'; }
          pushedRef.current[i] = false;
        }
        return;
      }
      flying.push(i);
      const f = 1 - d / R; // stronger nearer the click
      const mag = FONT_PX * (0.28 + s.seed * 0.5) * (0.55 + 0.45 * f);
      const delay = Math.min(140, d * 0.3);
      if (s.seed > 0.55) g.classList.add('bursting'); // accent flash on some pieces
      g.style.transition = `transform 680ms cubic-bezier(0.42, 0.02, 0.25, 1) ${delay}ms, opacity 620ms ease-in ${delay + 300}ms`;
      g.style.transform = `translate(${(dx / d) * mag}px, ${(dy / d) * mag}px) rotate(${(s.seed - 0.5) * 260}deg)`;
      g.style.opacity = '0';
      if (edge) { edge.style.transition = `opacity 480ms ease ${delay}ms`; edge.style.opacity = '0'; }
      pushedRef.current[i] = false;
    });
    timersRef.current.push(window.setTimeout(() => {
      flying.forEach((i) => {
        const g = shardRefs.current[i];
        if (!g) return;
        const s = geom.shards[i];
        const delay = s.seed * 170;
        g.style.transition = `transform 900ms cubic-bezier(0.24, 1.36, 0.35, 1) ${delay}ms, opacity 520ms ease ${delay}ms`;
        g.style.transform = 'translate(0px, 0px) rotate(0deg)';
        g.style.opacity = '1';
        timersRef.current.push(window.setTimeout(() => g.classList.remove('bursting'), delay + 500));
      });
      timersRef.current.push(window.setTimeout(() => { stateRef.current = 'idle'; }, 1200));
    }, 880));
  };

  return (
    <div className="logo-lockup" role="img" aria-label="faultgraph">
      <h1 className={`logo${geom ? ' has-shards' : ''}`} aria-hidden="true">
        <span className="logo-sizer">{word}</span>
        {!geom && !reducedRef.current && (
          <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
            <text ref={measureRef} className="sw-text" x="0" y="0">{word}</text>
          </svg>
        )}
        {geom && (
          <svg
            ref={svgRef}
            className="sw-svg"
            viewBox={geom.vb.join(' ')}
            preserveAspectRatio="xMidYMid meet"
            onPointerMove={onMove}
            onPointerLeave={onLeave}
            onClick={onBurst}
            aria-hidden="true"
          >
            <defs>
              <text id={`sww${uid}`} className="sw-text" x="0" y="0">{word}</text>
              {geom.shards.map((s, i) => (
                <clipPath id={`swc${uid}-${i}`} key={`c${i}`}>
                  <polygon points={s.path} />
                </clipPath>
              ))}
            </defs>
            {geom.shards.map((s, i) => (
              <g className="sw-g" key={i} ref={(el) => { shardRefs.current[i] = el; }}>
                <use href={`#sww${uid}`} clipPath={`url(#swc${uid}-${i})`} />
                <polygon points={s.path} className="sw-edge" ref={(el) => { edgeRefs.current[i] = el; }} />
              </g>
            ))}
          </svg>
        )}
      </h1>
    </div>
  );
}

function ScrollCue() {
  return (
    <div className="cue" aria-hidden="true">
      <span className="cue-line" />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Scroll system: reveal on intersection, parallax scrub, hover light  */
/* ------------------------------------------------------------------ */
function useScrollSystem() {
  useEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const revealEls = Array.from(document.querySelectorAll<HTMLElement>('.reveal'));
    if (reduce) {
      revealEls.forEach((el) => el.classList.add('in'));
      return;
    }
    const staggerGroups = Array.from(document.querySelectorAll<HTMLElement>('[data-stagger]'));
    for (const g of staggerGroups) {
      Array.from(g.children).forEach((child, i) => {
        (child as HTMLElement).style.setProperty('--d', `${i * 110}ms`);
      });
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            e.target.classList.add('in');
            io.unobserve(e.target);
          }
        }
      },
      { threshold: 0.18 }
    );
    revealEls.forEach((el) => io.observe(el));

    const scrubEls = Array.from(document.querySelectorAll<HTMLElement>('[data-scrub]'));
    const lnav = document.querySelector<HTMLElement>('.lnav');
    const heroIn = document.querySelector<HTMLElement>('.hero-in');
    const ghost = document.querySelector<HTMLElement>('.ghost');
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (lnav) lnav.classList.toggle('shown', window.scrollY > window.innerHeight * 0.72);
        const prog = document.querySelector<HTMLElement>('.progress span');
        if (prog) {
          const max = document.documentElement.scrollHeight - window.innerHeight;
          prog.style.transform = `scaleX(${max > 0 ? window.scrollY / max : 0})`;
        }
        const vh = window.innerHeight;
        const y = window.scrollY;
        if (heroIn && y < vh * 1.2) {
          heroIn.style.transform = `translateY(${y * 0.24}px)`;
          heroIn.style.opacity = String(Math.max(0, 1 - y / (vh * 0.85)));
        }
        if (ghost && y < vh * 1.2) {
          ghost.style.setProperty('--gy', `${y * -0.1}px`);
        }
        for (const el of scrubEls) {
          const r = el.getBoundingClientRect();
          const p = Math.min(1, Math.max(0, 1 - (r.top + r.height / 2 - vh / 2) / (vh / 2)));
          el.style.setProperty('--sy', `${(1 - p) * 36 - 18}px`);
        }
      });
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });

    const tiltEls = Array.from(document.querySelectorAll<HTMLElement>('[data-tilt]'));
    const cleanups: Array<() => void> = [];
    for (const el of tiltEls) {
      const move = (ev: PointerEvent) => {
        const r = el.getBoundingClientRect();
        const x = (ev.clientX - r.left) / r.width;
        const y = (ev.clientY - r.top) / r.height;
        el.style.setProperty('--rx', `${(0.5 - y) * 5}deg`);
        el.style.setProperty('--ry', `${(x - 0.5) * 6}deg`);
        el.style.setProperty('--mx', `${x * 100}%`);
        el.style.setProperty('--my', `${y * 100}%`);
      };
      const leave = () => {
        el.style.setProperty('--rx', '0deg');
        el.style.setProperty('--ry', '0deg');
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerleave', leave);
      cleanups.push(() => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerleave', leave);
      });
    }
    return () => {
      io.disconnect();
      window.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(raf);
      cleanups.forEach((fn) => fn());
    };
  }, []);
}

/* ------------------------------------------------------------------ */
/* Landing nav: hidden on the hero, slides in once scrolled past it     */
/* ------------------------------------------------------------------ */
function LandingNav() {
  return (
    <header className="lnav">
      <div className="lnav-in glass">
        <a className="lnav-brand" href="/" aria-label="faultgraph home">
          <svg viewBox="0 0 64 64" aria-hidden="true">
            <rect x="1.5" y="1.5" width="61" height="61" rx="14" fill="#000" stroke="rgba(255,255,255,0.22)" strokeWidth="2" />
            <g stroke="rgba(255,255,255,0.75)" strokeWidth="2.6">
              <line x1="20" y1="44" x2="20" y2="20" /><line x1="20" y1="20" x2="46" y2="32" />
            </g>
            <polyline points="18,46 26,36 31,41 39,29 46,34" fill="none" stroke="#c22040" strokeWidth="4" strokeLinejoin="round" strokeLinecap="round" />
            <circle cx="20" cy="20" r="5.2" fill="#fff" /><circle cx="46" cy="32" r="5.2" fill="#fff" /><circle cx="20" cy="44" r="5.2" fill="#fff" />
          </svg>
          faultgraph
        </a>
        <nav aria-label="Main">
          <a href="/how-it-works">How it works</a>
          <a href="/maps">Maps</a>
          <a href="/pricing">Pricing</a>
          <a href="/docs">Docs</a>
          <a href="/setup">AI tool setup</a>
          <a className="btn small" href="/app/">Open Faultgraph</a>
        </nav>
      </div>
    </header>
  );
}

function copyCommand(btn: HTMLButtonElement, text: string) {
  const done = () => {
    btn.textContent = 'Copied';
    window.setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
  };
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).then(done).catch(done);
  } else {
    done();
  }
}

function Section({ children, className = '', id }: { children: ReactNode; className?: string; id?: string }) {
  return <section className={`band ${className}`} id={id}><div className="wrap">{children}</div></section>;
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */
export default function App() {
  useScrollSystem();
  return (
    <div className="page">
      <LandingNav />
      <div className="progress" aria-hidden="true"><span /></div>
      <main>
        {/* ------------------------------------------------------ hero */}
        <section className="hero">
          <Silk />
          <div className="wrap hero-in">
            <p className="hero-kicker"><span className="hero-pill">Open-source code intelligence</span></p>
            <Logotype />
            <p className="hero-line">Every change has a <em>blast radius</em>. See yours.</p>
            <div className="hero-cta">
              <a className="btn" href="/app/">Open the workbench</a>
              <a className="btn-text" href="https://github.com/cynox-66/faultgraph" target="_blank" rel="noreferrer">Star on GitHub</a>
            </div>
          </div>
          <div className="ghost" aria-hidden="true">faultgraph</div>
          <ScrollCue />
        </section>

        {/* -------------------------------------------- marquee divider */}
        <div className="marquee" aria-hidden="true">
          <div className="marquee-track">
            {[0, 1].map((n) => (
              <div className="marquee-set" key={n}>
                <span>Will break</span><span className="star">✦</span>
                <span>Check these</span><span className="star">✦</span>
                <span>Not affected</span><span className="star">✦</span>
                <span>Read-only</span><span className="star">✦</span>
                <span>Static import graph</span><span className="star">✦</span>
                <span>No uploads</span><span className="star">✦</span>
              </div>
            ))}
          </div>
        </div>

        {/* -------------------------------------------- editorial line */}
        <Section className="statement">
          <div className="statement-panel glass reveal" data-tilt data-scrub>
            <p className="big">
              Faultgraph reads your codebase and shows what a change will break,
              what needs a look, and what is <em>provably safe</em>. Before review.
              Before the agent touches it.
            </p>
            <div className="statement-aside" aria-hidden="true">
              <div className="diff-card">
                <span className="diff-head">git diff src/api/orders.ts</span>
                <span className="diff-line diff-ctx"> import &#123; db &#125; from '../../db/client'</span>
                <span className="diff-line diff-add">+ import &#123; format &#125; from '../../utils/format'</span>
                <span className="diff-line diff-ctx"> export async function listOrders() &#123;</span>
                <span className="diff-line diff-add">+   return format(await db.orders.all())</span>
              </div>
              <div className="aside-buckets">
                <span className="bucket bucket-break">will break</span>
                <span className="bucket">check these</span>
                <span className="bucket">not affected</span>
              </div>
            </div>
          </div>
        </Section>

        {/* ------------------------------------------------- the story */}
        <Section className="story" id="how-it-works">
          <p className="eyebrow reveal">How it works</p>
          <div className="story-rows" data-stagger>
            <div className="srow glass reveal" data-tilt>
              <span className="srow-num">01</span>
              <span className="srow-ghost" aria-hidden="true">scan</span>
              <div className="srow-body">
                <h3>Scan</h3>
                <p>Point it at a GitHub repo or a local folder. It reads imports statically and flags what it cannot resolve. It never runs or uploads your code.</p>
              </div>
            </div>
            <div className="srow glass reveal" data-tilt>
              <span className="srow-num">02</span>
              <span className="srow-ghost" aria-hidden="true">map</span>
              <div className="srow-body">
                <h3>Map</h3>
                <p>Every file, import and cycle in one picture. Focus a file and the graph shows what reaches it and what it reaches.</p>
              </div>
            </div>
            <div className="srow glass reveal" data-tilt>
              <span className="srow-num">03</span>
              <span className="srow-ghost" aria-hidden="true">decide</span>
              <div className="srow-body">
                <h3>Decide</h3>
                <p>Three buckets: <em>will break</em>, <em>check these</em>, <em>not affected</em> — each with the path and the reason behind it.</p>
              </div>
            </div>
          </div>
        </Section>

        {/* ------------------------------------------------- answers */}
        <Section className="answers" id="answers">
          <p className="eyebrow reveal">The answer, in three buckets</p>
          <div className="verdicts" data-stagger>
            <div className="verdict glass reveal" data-tilt>
              <span className="verdict-tag brk">Will break</span>
              <p>Files that import what you changed, directly or through a chain. Each listed with the exact import path behind it.</p>
            </div>
            <div className="verdict glass reveal" data-tilt>
              <span className="verdict-tag chk">Check these</span>
              <p>Touchpoints the graph cannot prove safe: unresolved imports and cycles that cross your change.</p>
            </div>
            <div className="verdict glass reveal" data-tilt>
              <span className="verdict-tag safe">Not affected</span>
              <p>Everything provably untouched. Skip the re-review and the re-test with a clear conscience.</p>
            </div>
          </div>
        </Section>

        {/* ------------------------------------------------- supports */}
        <Section className="supports" id="supports">
          <p className="eyebrow reveal">What it works with</p>
          <div className="chips reveal">
            <span className="chip glass">TypeScript &amp; JavaScript</span>
            <span className="chip glass">Static import graph</span>
            <span className="chip glass">Public GitHub repos</span>
            <span className="chip glass">Local folders via npx</span>
            <span className="chip glass">MCP: Claude Code, Antigravity, Codex</span>
            <span className="chip glass">Read-only: never runs or uploads code</span>
          </div>
          <p className="chips-sub reveal">Dynamic imports and bundler aliases are out of scope, and the coverage summary says exactly what could not be resolved.</p>
        </Section>

        {/* ------------------------------------------------- showcase */}
        <Section className="showcase">
          <div className="shot-frame glass reveal" data-scrub>
            <GraphPlayground />
          </div>
          <p className="shot-cap reveal">A live sketch of the map: drag the files, hover one to trace its imports. The burgundy loop is a cycle. The real map renders your codebase in the workbench.</p>
          <div className="hero-cta reveal">
            <a className="btn" href="/app/">Open the workbench</a>
          </div>
        </Section>

        {/* -------------------------------------------------- install */}
        <Section className="install" id="install">
          <p className="eyebrow reveal">Run it on your code</p>
          <div className="cmd glass reveal" data-tilt>
            <code>npx github:cynox-66/faultgraph scan .</code>
            <button
              type="button"
              className="cmd-copy"
              onClick={(ev) => copyCommand(ev.currentTarget, 'npx github:cynox-66/faultgraph scan .')}
            >Copy</button>
          </div>
          <p className="cmd-sub reveal">Scans a folder and opens the map on your machine. Nothing is installed into your project, nothing is uploaded.</p>
          <p className="cmd-sub reveal"><a className="btn-text" href="/setup">Set it up in your AI tool</a></p>
        </Section>
      </main>

      <footer className="foot">
        <div className="wrap foot-in">
          <p className="foot-note">Read-only. It never executes scanned code and never sends your source anywhere. Free and open source, MIT.</p>
          <nav className="foot-links" aria-label="Footer">
            <a href="/maps">Maps</a>
            <a href="/how-it-works">How it works</a>
            <a href="/docs">Docs</a>
            <a href="/pricing">Pricing</a>
            <a href="/setup">AI tool setup</a>
            <a href="https://github.com/cynox-66/faultgraph">GitHub</a>
            <a href="mailto:devj2311@gmail.com">Contact</a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
