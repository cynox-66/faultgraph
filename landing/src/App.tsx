import { useEffect, useRef, useState, type ReactNode } from 'react';

/* ------------------------------------------------------------------ */
/* Reveal on scroll                                                    */
/* ------------------------------------------------------------------ */
function Reveal({ children, className = '', delay = 0 }: { children: ReactNode; className?: string; delay?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) { el.classList.add('in'); io.disconnect(); }
      },
      { threshold: 0.15 }
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    <div ref={ref} className={`reveal ${className}`} style={{ transitionDelay: `${delay}ms` }}>
      {children}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Brand mark: three nodes on a dependency path                        */
/* ------------------------------------------------------------------ */
function Mark() {
  return (
    <svg className="mark" viewBox="0 0 32 32" aria-hidden="true">
      <rect x="1.5" y="1.5" width="29" height="29" rx="8" fill="#0a1120" stroke="rgba(122,168,255,0.35)" strokeWidth="1" />
      <path d="M9 21.5 L16 10.5 L23 18.5" fill="none" stroke="#4f8dff" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="9" cy="21.5" r="2.6" fill="#4f8dff" />
      <circle cx="16" cy="10.5" r="2.6" fill="#eef2ff" />
      <circle cx="23" cy="18.5" r="2.6" fill="#ff5c6c" />
    </svg>
  );
}

/* ------------------------------------------------------------------ */
/* Hero canvas: a living dependency graph                              */
/* ------------------------------------------------------------------ */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function GraphCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    type NodeP = { x: number; y: number; r: number; ph: number };
    let nodes: NodeP[] = [];
    let edges: [number, number][] = [];
    let paths: { idx: number[]; color: string }[] = [];
    let W = 0, H = 0, dpr = 1, raf = 0;

    const rand = mulberry32(20261203);

    function build() {
      nodes = []; edges = []; paths = [];
      const cols = 9, rows = 6;
      for (let c = 0; c < cols; c++) {
        for (let r = 0; r < rows; r++) {
          if (rand() < 0.22) continue;
          nodes.push({
            x: (c + 0.5 + (rand() - 0.5) * 0.72) / cols,
            y: (r + 0.5 + (rand() - 0.5) * 0.72) / rows,
            r: 1.4 + rand() * 2.2,
            ph: rand() * Math.PI * 2,
          });
        }
      }
      // connect to 1-2 nearest neighbours to the right
      for (let i = 0; i < nodes.length; i++) {
        const ns = nodes
          .map((n, j) => ({ j, d: Math.hypot(n.x - nodes[i].x, n.y - nodes[i].y) }))
          .filter((o) => o.j !== i && nodes[o.j].x > nodes[i].x - 0.02)
          .sort((a, b) => a.d - b.d)
          .slice(0, 2);
        for (const o of ns) edges.push([i, o.j]);
      }
      // three glowing "dependency paths"
      const colors = ['#ff5c6c', '#ffb224', '#3ddc97'];
      for (let p = 0; p < 3; p++) {
        const chain: number[] = [];
        let cur = Math.floor(rand() * nodes.length);
        for (let s = 0; s < 7; s++) {
          chain.push(cur);
          const next = edges.filter(([a]) => a === cur).map(([, b]) => b);
          if (!next.length) break;
          cur = next[Math.floor(rand() * next.length)];
        }
        if (chain.length > 2) paths.push({ idx: chain, color: colors[p] });
      }
    }

    function resize() {
      const rect = canvas.parentElement!.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = rect.width; H = rect.height;
      canvas.width = W * dpr; canvas.height = H * dpr;
      canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
    }

    function draw(t: number) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const scroll = Math.min(window.scrollY / (H || 1), 1);
      const ox = scroll * -40, oy = scroll * 60;
      const px = (n: NodeP) => n.x * W + ox + Math.sin(t / 2400 + n.ph) * 6;
      const py = (n: NodeP) => n.y * H + oy + Math.cos(t / 2800 + n.ph) * 6;

      ctx.lineWidth = 1;
      for (const [a, b] of edges) {
        ctx.strokeStyle = 'rgba(139,147,173,0.10)';
        ctx.beginPath(); ctx.moveTo(px(nodes[a]), py(nodes[a])); ctx.lineTo(px(nodes[b]), py(nodes[b])); ctx.stroke();
      }
      // pulses along highlighted paths
      for (const p of paths) {
        for (let s = 0; s < p.idx.length - 1; s++) {
          ctx.strokeStyle = p.color + '2e';
          ctx.beginPath(); ctx.moveTo(px(nodes[p.idx[s]]), py(nodes[p.idx[s]])); ctx.lineTo(px(nodes[p.idx[s + 1]]), py(nodes[p.idx[s + 1]])); ctx.stroke();
        }
        const total = p.idx.length - 1;
        const prog = ((t / 2600) + p.idx[0] * 0.13) % 1;
        const seg = Math.min(Math.floor(prog * total), total - 1);
        const f = prog * total - seg;
        const x = px(nodes[p.idx[seg]]) + (px(nodes[p.idx[seg + 1]]) - px(nodes[p.idx[seg]])) * f;
        const y = py(nodes[p.idx[seg]]) + (py(nodes[p.idx[seg + 1]]) - py(nodes[p.idx[seg]])) * f;
        ctx.fillStyle = p.color;
        ctx.shadowColor = p.color; ctx.shadowBlur = 12;
        ctx.beginPath(); ctx.arc(x, y, 2.6, 0, Math.PI * 2); ctx.fill();
        ctx.shadowBlur = 0;
      }
      for (const n of nodes) {
        ctx.fillStyle = 'rgba(158,168,200,0.55)';
        ctx.beginPath(); ctx.arc(px(n), py(n), n.r, 0, Math.PI * 2); ctx.fill();
      }
    }

    function loop(t: number) { draw(t); raf = requestAnimationFrame(loop); }
    resize(); build();
    const ro = new ResizeObserver(() => { resize(); build(); if (reduce) draw(0); });
    ro.observe(canvas.parentElement!);
    if (reduce) draw(0); else raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, []);
  return <canvas ref={ref} className="graph-canvas" aria-hidden="true" />;
}

/* ------------------------------------------------------------------ */
/* Typing install command                                              */
/* ------------------------------------------------------------------ */
function InstallCommand() {
  const cmd = 'npx github:cynox-66/faultgraph scan .';
  const [n, setN] = useState(0);
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || !el) { setN(cmd.length); return; }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        let i = 0;
        const id = window.setInterval(() => {
          i += 1; setN(i);
          if (i >= cmd.length) window.clearInterval(id);
        }, 34);
      }
    }, { threshold: 0.4 });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <div ref={ref} className="cmd" role="group" aria-label="Install command">
      <span className="cmd-prompt" aria-hidden="true">$</span>
      <span className="cmd-text">{cmd.slice(0, n)}</span>
      <span className="cmd-caret" aria-hidden="true" />
      <button
        className="cmd-copy"
        type="button"
        onClick={() => {
          navigator.clipboard?.writeText(cmd).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          }).catch(() => {});
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Tilt-on-scroll frame                                                */
/* ------------------------------------------------------------------ */
function Tilt({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const r = el.getBoundingClientRect();
      const vh = window.innerHeight || 1;
      const p = Math.min(Math.max(1 - (r.top - vh * 0.12) / (vh * 0.55), 0), 1);
      el.style.transform = `perspective(1400px) rotateX(${(1 - p) * 16}deg) translateY(${(1 - p) * 28}px)`;
      el.style.opacity = String(0.55 + p * 0.45);
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => { cancelAnimationFrame(raf); window.removeEventListener('scroll', onScroll); window.removeEventListener('resize', onScroll); };
  }, []);
  return <div ref={ref} className="tilt">{children}</div>;
}

/* ------------------------------------------------------------------ */
/* Pointer-glow card                                                   */
/* ------------------------------------------------------------------ */
function GlowCard({ children, className = '' }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={ref}
      className={`glow-card ${className}`}
      onPointerMove={(e) => {
        const el = ref.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        el.style.setProperty('--gx', `${e.clientX - r.left}px`);
        el.style.setProperty('--gy', `${e.clientY - r.top}px`);
      }}
    >
      {children}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */
export default function App() {
  return (
    <div className="page">
      <header className="nav">
        <div className="nav-in">
          <a className="brand" href="/" aria-label="faultgraph home">
            <Mark />
            <span>faultgraph</span>
          </a>
          <nav className="nav-links" aria-label="Main">
            <a href="#maps">Maps</a>
            <a href="#how">How it works</a>
            <a href="/docs.html">Docs</a>
            <a href="/pricing.html">Pricing</a>
          </nav>
          <div className="nav-cta">
            <a className="nav-gh" href="https://github.com/cynox-66/faultgraph" target="_blank" rel="noreferrer">
              <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>
              GitHub
            </a>
            <a className="btn btn-small" href="/app/">Open the app</a>
          </div>
        </div>
      </header>

      {/* ------------------------------------------------- hero ------ */}
      <section className="hero">
        <GraphCanvas />
        <div className="wrap hero-in">
          <Reveal>
            <p className="eyebrow"><span className="eyebrow-dot" />Open-source code intelligence</p>
          </Reveal>
          <Reveal delay={80}>
            <h1>Every change has a blast radius. <em>See yours.</em></h1>
          </Reveal>
          <Reveal delay={160}>
            <p className="lede">
              Faultgraph reads your TypeScript codebase and service topology, then shows
              what a change will break, what needs a second look, and what is provably
              safe. Before review. Before the agent touches it.
            </p>
          </Reveal>
          <Reveal delay={240} className="hero-cta">
            <a className="btn" href="/app/">Open the workbench</a>
            <InstallCommand />
          </Reveal>
          <Reveal delay={320}>
            <p className="hero-note">Read-only. Local-first. Nothing executes, nothing leaves your machine.</p>
          </Reveal>
        </div>
        <div className="wrap hero-shot">
          <Tilt>
            <div className="shot-frame">
              <div className="shot-bar" aria-hidden="true"><i /><i /><i /><span>faultgraph - codebase map</span></div>
              <img src="/assets/app-code-map.png" alt="The Faultgraph workbench showing a codebase map: TypeScript files as nodes in a dependency graph, with the file list on the left and a focus graph on the right" loading="eager" />
            </div>
          </Tilt>
        </div>
      </section>

      {/* -------------------------------------------- trust strip ---- */}
      <section className="strip">
        <div className="wrap strip-in">
          <span className="chip">MIT licensed</span>
          <span className="chip">Read-only by design</span>
          <span className="chip">Runs against your local checkout</span>
          <span className="chip">TypeScript and JavaScript today</span>
          <span className="chip">No account, no upload</span>
        </div>
      </section>

      {/* ---------------------------------------------- problem ------ */}
      <section className="section problem">
        <div className="wrap split">
          <Reveal className="split-head">
            <p className="kicker">The problem</p>
            <h2>Blast radius should not be a guess.</h2>
            <p className="sub">
              You change a file and hope the graph is small. Reviewers skim and hope too.
              Agents edit blind. Faultgraph answers one question with three buckets, then
              shows its work.
            </p>
          </Reveal>
          <div className="verdicts">
            <Reveal delay={60}>
              <GlowCard className="verdict">
                <span className="pill pill-red">Will break</span>
                <p>Files and services on a dependency path from the change. If something fails, it fails here first. Start the review here.</p>
              </GlowCard>
            </Reveal>
            <Reveal delay={140}>
              <GlowCard className="verdict">
                <span className="pill pill-amber">Check these</span>
                <p>Edges the graph cannot confirm. A human or an agent should look before this ships.</p>
              </GlowCard>
            </Reveal>
            <Reveal delay={220}>
              <GlowCard className="verdict">
                <span className="pill pill-green">Not affected</span>
                <p>Everything the graph proves is untouched, with the path reasoning attached.</p>
              </GlowCard>
            </Reveal>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------- maps ------ */}
      <section className="section" id="maps">
        <div className="wrap">
          <Reveal className="center">
            <p className="kicker">Two maps, one truth</p>
            <h2>One for code. One for services.</h2>
            <p className="sub">Zoom from a single import to the services that feel it.</p>
          </Reveal>
          <div className="map-grid">
            <Reveal delay={80}>
              <GlowCard className="map-card">
                <img src="/assets/app-code-map.png" alt="Codebase map view in Faultgraph, showing import relationships between TypeScript files and the cycles between them" loading="lazy" />
                <div className="map-meta">
                  <h3>Codebase map</h3>
                  <p>Every file, import and cycle in one picture. Search, focus and trace any path between two files.</p>
                </div>
              </GlowCard>
            </Reveal>
            <Reveal delay={180}>
              <GlowCard className="map-card">
                <img src="/assets/app-service-map.png" alt="Service map view in Faultgraph, showing services as nodes with dependency edges between them" loading="lazy" />
                <div className="map-meta">
                  <h3>Service map</h3>
                  <p>Your services as nodes, their dependencies as edges. See which service feels a change before deploy.</p>
                </div>
              </GlowCard>
            </Reveal>
          </div>
        </div>
      </section>

      {/* ------------------------------------------- how it works ---- */}
      <section className="section" id="how">
        <div className="wrap">
          <Reveal className="center">
            <p className="kicker">How it works</p>
            <h2>Repo to verdict in three steps.</h2>
          </Reveal>
          <div className="steps">
            <Reveal delay={60}>
              <div className="step">
                <span className="step-node">01</span>
                <h3>Scan</h3>
                <p>Point the CLI at a GitHub URL or a local checkout. It reads the code; it never installs or runs it.</p>
              </div>
            </Reveal>
            <Reveal delay={160}>
              <div className="step">
                <span className="step-node">02</span>
                <h3>Map</h3>
                <p>Faultgraph builds the dependency graph: imports, cycles, service edges, unresolved references flagged honestly.</p>
              </div>
            </Reveal>
            <Reveal delay={260}>
              <div className="step">
                <span className="step-node">03</span>
                <h3>Judge</h3>
                <p>Pick a file. Get the three buckets with the exact paths behind every verdict, ready for a reviewer or an agent.</p>
              </div>
            </Reveal>
          </div>
        </div>
      </section>

      {/* --------------------------------------------- final CTA ----- */}
      <section className="section final">
        <div className="wrap center">
          <Reveal>
            <h2>Stop guessing. Start seeing.</h2>
            <p className="sub">Open the workbench, scan a repo, and look at your codebase the way the compiler almost does.</p>
          </Reveal>
          <Reveal delay={120} className="hero-cta final-cta">
            <a className="btn" href="/app/">Open the workbench</a>
            <a className="btn btn-ghost" href="https://github.com/cynox-66/faultgraph" target="_blank" rel="noreferrer">Star on GitHub</a>
          </Reveal>
        </div>
      </section>

      <footer className="footer">
        <div className="wrap footer-in">
          <div className="footer-brand">
            <Mark />
            <p>faultgraph. Read-only: it never executes scanned code, never runs installs, and never sends your source anywhere.</p>
          </div>
          <nav className="footer-links" aria-label="Footer">
            <a href="/">Home</a>
            <a href="/docs.html">Docs</a>
            <a href="/pricing.html">Pricing</a>
            <a href="https://github.com/cynox-66/faultgraph" target="_blank" rel="noreferrer">GitHub</a>
            <a href="/docs.html#privacy">Privacy</a>
            <a href="/docs.html#security">Security</a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
