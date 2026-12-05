import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Silk, ShatterWord } from './Hero';

const GraphPlayground = lazy(() => import('./bits/GraphPlayground'));
const CMD = 'npx github:cynox-66/faultgraph scan .';

function Mark() {
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" width="22" height="22">
      <rect x="1.5" y="1.5" width="61" height="61" rx="14" fill="#000" stroke="rgba(255,255,255,0.22)" strokeWidth="2" />
      <g stroke="rgba(255,255,255,0.75)" strokeWidth="2.6"><line x1="20" y1="44" x2="20" y2="20" /><line x1="20" y1="20" x2="46" y2="32" /></g>
      <polyline points="18,46 26,36 31,41 39,29 46,34" fill="none" stroke="#c22040" strokeWidth="4" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx="20" cy="20" r="5.2" fill="#fff" /><circle cx="46" cy="32" r="5.2" fill="#fff" /><circle cx="20" cy="44" r="5.2" fill="#fff" />
    </svg>
  );
}

function useCopy(text: string) {
  const [done, setDone] = useState(false);
  const copy = () => {
    const ok = () => { setDone(true); window.setTimeout(() => setDone(false), 1600); };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(ok, ok); else ok();
  };
  return [done, copy] as const;
}

/* Header: absent on the hero, a glass pill slides in once the hero is gone. */
function Nav({ show }: { show: boolean }) {
  return (
    <header className={`nav${show ? ' on' : ''}`} aria-hidden={!show}>
      <div className="nav-pill">
        <a className="brand" href="/" tabIndex={show ? 0 : -1}><Mark />faultgraph</a>
        <nav aria-label="Main">
          <a href="/how-it-works" tabIndex={show ? 0 : -1}>How it works</a>
          <a href="/maps" tabIndex={show ? 0 : -1}>Maps</a>
          <a href="/docs" tabIndex={show ? 0 : -1}>Docs</a>
          <a href="/setup" tabIndex={show ? 0 : -1}>AI tools</a>
        </nav>
        <a className="btn sm" href="/app/" tabIndex={show ? 0 : -1}>Open workbench</a>
      </div>
    </header>
  );
}

/* Pointer light for glass: sets two CSS variables, the sheen moves by transform only. */
function useGlass() {
  useEffect(() => {
    if (window.matchMedia('(pointer: coarse)').matches) return;
    const els = Array.from(document.querySelectorAll<HTMLElement>('.glass'));
    const offs: Array<() => void> = [];
    for (const el of els) {
      const mv = (e: PointerEvent) => {
        const r = el.getBoundingClientRect();
        el.style.setProperty('--mx', `${e.clientX - r.left}px`);
        el.style.setProperty('--my', `${e.clientY - r.top}px`);
      };
      el.addEventListener('pointermove', mv, { passive: true });
      offs.push(() => el.removeEventListener('pointermove', mv));
    }
    return () => offs.forEach((f) => f());
  }, []);
}

/* Reveals only add motion: content is visible from the first paint. */
function useReveal() {
  useEffect(() => {
    const els = Array.from(document.querySelectorAll<HTMLElement>('.rv'));
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const io = new IntersectionObserver((es) => {
      for (const e of es) if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
    }, { rootMargin: '0px 0px 15% 0px', threshold: 0 });
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, []);
}

function LazyWhenNear({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { setNear(true); io.disconnect(); } }, { rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return <div ref={ref} className="lazy-gp">{near ? children : null}</div>;
}

export default function App() {
  const sentinel = useRef<HTMLDivElement>(null);
  const [navOn, setNavOn] = useState(false);
  const [copied, copy] = useCopy(CMD);
  useGlass();
  useReveal();
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setNavOn(!e.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <>
      <Nav show={navOn} />
      <main>
        <section className="hero">
          <Silk />
          <div className="hero-in">
            <ShatterWord />
            <p className="hero-line">Every change has a blast radius. <b>See yours.</b></p>
            <div className="hero-cta">
              <a className="btn" href="/app/">Open workbench</a>
              <button type="button" className="btn ghost mono" onClick={copy}>
                {copied ? 'Copied' : 'Copy npx command'}
              </button>
            </div>
          </div>
          <div ref={sentinel} className="sentinel" aria-hidden="true" />
        </section>

        <section className="band">
          <div className="wrap">
            <h2 className="rv">Change one file. Watch what moves.</h2>
            <p className="sub rv">Drag the nodes. Click one to light everything that depends on it.</p>
            <div className="glass frame rv">
              <LazyWhenNear>
                <Suspense fallback={null}><GraphPlayground /></Suspense>
              </LazyWhenNear>
              <ul className="legend" aria-label="Legend">
                <li><i className="k brk" />will break</li>
                <li><i className="k chk" />check these</li>
                <li><i className="k safe" />not affected</li>
              </ul>
            </div>
          </div>
        </section>

        <section className="band">
          <div className="wrap">
            <div className="cards">
              {[
                ['01', 'Load', 'A GitHub link or a folder. Read-only, nothing leaves your machine.'],
                ['02', 'Pick', 'Choose the file you plan to change.'],
                ['03', 'See impact', 'Will break, check these, not affected. With the import path for each.'],
              ].map(([n, t, d]) => (
                <article className="glass card rv" key={n}>
                  <span className="n mono">{n}</span>
                  <h3>{t}</h3>
                  <p>{d}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="band" id="install">
          <div className="wrap">
            <h2 className="rv">Run it on your code.</h2>
            <div className="glass cmd rv">
              <code>{CMD}</code>
              <button type="button" className="btn sm" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
            </div>
            <ul className="tools rv" aria-label="Works with">
              <li>Claude Code</li><li>Antigravity</li><li>Codex</li><li className="dim">via MCP</li>
            </ul>
            <p className="sub rv"><a href="/setup">Set it up in your AI tool</a> · <a href="/docs">Docs</a></p>
          </div>
        </section>
      </main>

      <footer className="foot">
        <div className="wrap foot-in">
          <nav aria-label="Footer">
            <a href="/how-it-works">How it works</a><a href="/maps">Maps</a><a href="/docs">Docs</a>
            <a href="/pricing">Pricing</a><a href="/setup">AI tools</a>
            <a href="https://github.com/cynox-66/faultgraph">GitHub</a><a href="mailto:devj2311@gmail.com">Contact</a>
          </nav>
          <p>Read-only. Never runs or uploads your code. Free and open source, MIT.</p>
        </div>
        <div className="bigmark" aria-hidden="true">faultgraph</div>
      </footer>
    </>
  );
}
