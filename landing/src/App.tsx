import { useEffect, useMemo, useRef, useState } from 'react';
import Cubes from './bits/Cubes';
import MetallicPaint from './bits/MetallicPaint';
import { sounds, unlockAudio } from './sound';
import { useLenis, useReveal, useScrollProgress, useUnlockAudio } from './hooks';

const SCENES = [0, 1, 2, 3] as const;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function Reveal({ children, className = '', delay = 0 }: { children: React.ReactNode; className?: string; delay?: number }) {
  const ref = useReveal<HTMLDivElement>();
  return (
    <div ref={ref} className={`rv ${className}`} style={{ ['--d' as string]: `${delay}s` }}>
      {children}
    </div>
  );
}

function Header() {
  const [muted, setMuted] = useState(() => localStorage.getItem('faultline-muted') === '1');
  return (
    <header className="top">
      <div className="wrap">
        <a className="brand" href="/" aria-label="Faultline home">
          <svg viewBox="0 0 32 32" aria-hidden="true">
            <g className="mk-half mk-tl">
              <path d="M8 2h16a6 6 0 0 1 6 6v4L2 20V8a6 6 0 0 1 6-6z" fill="#d9ff3f" />
              <path className="mk-crack" d="M30 12L2 20" stroke="#10140a" strokeWidth="1.6" fill="none" />
            </g>
            <g className="mk-half mk-br">
              <path d="M30 12L2 20v4a6 6 0 0 0 6 6h16a6 6 0 0 0 6-6V12z" fill="#24351a" />
            </g>
          </svg>
          faultline
        </a>
        <nav className="nav" aria-label="Sections">
          <a href="#ways">Ways to use</a>
          <a href="#maps">Two maps</a>
          <a href="/pricing">Pricing</a>
          <a href="/docs">Docs</a>
          <a href="/setup">AI tool setup</a>
        </nav>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <button
            type="button"
            className={`sound-toggle${muted ? '' : ' on'}`}
            aria-label={muted ? 'Unmute sounds' : 'Mute sounds'}
            aria-pressed={!muted}
            onClick={() => {
              unlockAudio();
              const next = !muted;
              setMuted(next);
              localStorage.setItem('faultline-muted', next ? '1' : '0');
              if (!next) sounds.click();
            }}
          >
            {muted ? (
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z" /><line x1="23" y1="9" x2="17" y2="15" /><line x1="17" y1="9" x2="23" y2="15" /></svg>
            ) : (
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M18.6 5.4a9 9 0 0 1 0 13.2" /></svg>
            )}
          </button>
          <a className="btn" href="/app/">Open Faultline</a>
        </div>
      </div>
    </header>
  );
}

function Hero() {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const scrollProgress = useScrollProgress(trackRef);
  // QA hook: ?p=0..1 pins the scrub for screenshots.
  const forced = Number(new URLSearchParams(window.location.search).get('p'));
  const flat = new URLSearchParams(window.location.search).has('flat');
  const progress = Number.isNaN(forced) || !new URLSearchParams(window.location.search).has('p') ? scrollProgress : forced;
  const scene = Math.min(SCENES.length - 1, Math.floor(progress * SCENES.length));
  const [playedScene, setPlayedScene] = useState(-1);

  useEffect(() => {
    if (scene !== playedScene) {
      setPlayedScene(scene);
      if (playedScene >= 0) {
        if (scene === SCENES.length - 1) sounds.settle();
        else sounds.scene();
      }
    }
  }, [scene, playedScene]);

  // Scroll-scrubbed cube grid, eased toward the scroll target so motion
  // feels weighted instead of stepped.
  const [smoothProgress, setSmoothProgress] = useState(0);
  const smoothRef = useRef(0);
  useEffect(() => {
    let raf = 0;
    const loop = (): void => {
      smoothRef.current += (progress - smoothRef.current) * 0.14;
      setSmooth(smoothRef.current);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [progress]);

  // Cubes charge up as you scroll; the lime comes from the cursor, not the
  // scroll position — edges stay dark olive until the pointer sweeps them.
  const cubeProps = useMemo(() => {
    const t = smoothProgress;
    const charge = Math.min(1, Math.max(0, (t - 0.45) / 0.45));
    return {
      gridSize: 13,
      gap: lerp(0.36, 0.16, t),
      maxAngle: lerp(18, 55, t),
      faceColor: '#101508',
      edgeColor: '#46552c',
      faceOpacity: lerp(0.1, 0.16, charge),
      shading: 0.9,
      edgeWidth: 1,
      radius: lerp(3, 5.2, t),
      speed: lerp(0.45, 1.35, t),
      brush: 1.2,
      perspective: lerp(0.25, 0.6, t),
      autoAnimate: true,
      rippleOnClick: true,
      rippleColor: '#d9ff3f',
      intro: true,
    };
  }, [smoothProgress]);

  return (
    <div className={`hero-track${flat ? ' flat' : ''}`} ref={trackRef}>
      <section className="hero-stage" aria-label="Faultline intro">
        <div className="hero-cubes" aria-hidden="true">
          <Cubes {...cubeProps} style={{ width: '100%', height: '100%' }} />
        </div>
        <div className="hero-vignette" aria-hidden="true" />
        <div className="rail" aria-hidden="true">
          <span className="rail-label">READ-ONLY CHANGE-RISK MAPS</span>
          <div className="rail-dots">
            {SCENES.map((s) => (
              <span key={s} className={`rail-dot${s === scene ? ' active' : ''}`} />
            ))}
          </div>
          <span className="rail-pct">{Math.round(progress * 100)}%</span>
        </div>
        <div className="hero-copy">
          <div className="wrap">
            <div className="hero-scenes">
              <div className={`hero-scene${scene === 0 ? ' active' : ' behind'}`}>
                <span className="kicker">Read-only change maps</span>
                <h1 className="hero-title" style={{ marginTop: 22 }}>
                  Change one file.{' '}
                  <span className="metal">
                    <span className="metal-inner">
                      <span className="metal-base" aria-hidden="true">See what moves.</span>
                      <MetallicPaint
                        text="See what moves."
                        fontFamily="'Bricolage Grotesque', 'Geist', sans-serif"
                        fontWeight={800}
                        color="#eaff4f"
                        backgroundColor="transparent"
                        speed={0.35}
                        dispersion={0.42}
                        scale={1}
                        mouseTilt
                        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
                      />
                    </span>
                  </span>
                </h1>
                <p className="hero-sub">
                  Paste a GitHub link or scan a folder. Faultline maps what depends on what and answers one
                  question: what can break if I change this?
                </p>
                <div className="hero-ctas">
                  <a className="btn" href="/app/" onClick={() => sounds.click()}>Open Faultline</a>
                  <a className="btn alt" href="/setup" onClick={() => sounds.click()}>Run it on your machine</a>
                </div>
                <p className="hero-fine">Runs in your browser. Read-only. Your uploaded files stay on your machine.</p>
              </div>
              <div className={`hero-scene${scene === 1 ? ' active' : ' behind'}`}>
                <span className="kicker">How it reads</span>
                <h2 className="hero-title" style={{ marginTop: 22 }}>Map every dependency.</h2>
                <p className="hero-sub">
                  Faultline reads your JS and TS files and draws who imports whom. Nothing installed, nothing
                  run, nothing uploaded.
                </p>
              </div>
              <div className={`hero-scene${scene === 2 ? ' active' : ' behind'}`}>
                <span className="kicker">How it answers</span>
                <h2 className="hero-title" style={{ marginTop: 22 }}>One question, three plain answers.</h2>
                <p className="hero-sub">
                  Will break, Check these, Not affected. Every answer lists the files or services behind it,
                  in plain language.
                </p>
                <div className="hero-legend">
                  <span className="lg-high"><i />WILL BREAK</span>
                  <span className="lg-degraded"><i />CHECK THESE</span>
                  <span className="lg-uncertain"><i />NOT AFFECTED</span>
                </div>
              </div>
              <div className={`hero-scene${scene === 3 ? ' active' : ' behind'}`}>
                <span className="kicker">Run it on your machine</span>
                <h2 className="hero-title" style={{ marginTop: 22 }}>Your code never leaves your machine.</h2>
                <p className="hero-sub">
                  One command scans a folder and opens the map locally. Or download the offline workbench as a
                  single HTML file. No account, no cookies, no analytics.
                </p>
                <div className="hero-ctas">
                  <a className="btn" href="/setup" onClick={() => sounds.click()}>Run it on your machine</a>
                  <a className="btn alt" href="/pricing" onClick={() => sounds.click()}>See pricing</a>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div className="scrolldown" aria-hidden="true">SCROLL</div>
      </section>
    </div>
  );
}

const WAYS = [
  {
    n: '01',
    title: 'Paste a public GitHub link',
    tag: 'Hosted',
    body: 'Drop a repo URL into the workbench and get a map of its JS/TS imports. Public repos only; a shared free cap keeps hosted scanning open to everyone.',
    cta: ['Open the workbench', '/app/'],
  },
  {
    n: '02',
    title: 'Scan a folder on your machine',
    tag: 'Available',
    body: 'One command scans your project and opens the map on 127.0.0.1. Nothing is installed into your project, nothing is uploaded.',
    code: 'npx github:cynox-66/faultline scan .',
    cta: ['Follow the setup', '/setup'],
  },
  {
    n: '03',
    title: 'Explore the built-in sample',
    tag: 'Available',
    body: 'Open the workbench and try a sample map first: pick a change, read the answer, see the why behind every line.',
    cta: ['Open the workbench', '/app/'],
  },
  {
    n: '04',
    title: 'Use it from your AI tool',
    tag: 'Available',
    body: 'Read-only tools over MCP for service and codebase maps. Works with Claude Code, Antigravity, Codex or any MCP client.',
    code: 'npx github:cynox-66/faultline serve',
    cta: ['Follow the setup', '/setup'],
  },
];

function Sections() {
  return (
    <>
      <section className="section" id="ways">
        <div className="wrap">
          <Reveal className="section-head">
            <span className="kicker">Ways to use</span>
            <h2>
              Start where your <em>code lives.</em>
            </h2>
          </Reveal>
          <div className="ways">
            {WAYS.map((w, i) => (
              <Reveal key={w.n} delay={i * 0.06}>
                <div className="way">
                  <span className="way-num">{w.n}</span>
                  <div>
                    <h3>
                      {w.title} <span className={`pill-tag${w.tag === 'Available' ? '' : ' off'}`}>{w.tag}</span>
                    </h3>
                    <p>{w.body}</p>
                    {w.code ? <code className="code-inline">{w.code}</code> : null}
                  </div>
                  <a className="btn alt" href={w.cta[1]} onClick={() => sounds.hover()}>{w.cta[0]}</a>
                </div>
              </Reveal>
            ))}
          </div>
        </div>
      </section>

      <section className="section" id="maps">
        <div className="wrap">
          <Reveal className="section-head">
            <span className="kicker">Two maps</span>
            <h2>
              Two maps, <em>one question.</em>
            </h2>
          </Reveal>
          <div className="cards2">
            <Reveal delay={0}>
              <div className="card">
                <h3>Codebase map</h3>
                <p className="q">What can break if I change this file?</p>
                <p>
                  Paste a public GitHub link or scan a folder. Faultline reads the JS and TS imports and
                  answers in three buckets: will break, check these, not affected — each with a one-line why.
                </p>
                <p>
                  It is a static import graph. It does not follow dynamic imports, bundler aliases or other
                  languages, and says so in the coverage summary.
                </p>
              </div>
            </Reveal>
            <Reveal delay={0.08}>
              <div className="card">
                <h3>Service map</h3>
                <p className="q">What can break if I change this service?</p>
                <p>
                  Explore the built-in sample system, or load your own dependency snapshot. Pick a change and
                  see which services sit downstream, with the strongest path and the weakest link.
                </p>
                <p>
                  Answers show simulated risk under stated rules. They are not outage predictions, and an
                  empty result does not mean safe.
                </p>
              </div>
            </Reveal>
          </div>
        </div>
      </section>

      <section className="section" id="proof">
        <div className="wrap">
          <Reveal className="section-head">
            <span className="kicker">Proof</span>
            <h2>
              See it <em>working.</em>
            </h2>
            <p>
              The live workbench on a real codebase: one file selected, everything it touches sorted into
              will break, check these and not affected, with the reason on every row.
            </p>
          </Reveal>
          <Reveal>
            <a className="shotwrap" href="/app/">
              <img
                src="/assets/app-code-map.png"
                alt="The Faultline workbench showing the codebase map for a selected file, with affected files grouped by impact and the reason for each."
                loading="lazy"
              />
            </a>
          </Reveal>
        </div>
      </section>

      <section className="section" id="limits">
        <div className="wrap">
          <Reveal className="section-head">
            <span className="kicker">Honest limits</span>
            <h2>
              What it will <em>and will not do.</em>
            </h2>
          </Reveal>
          <div className="dodont">
            <Reveal delay={0}>
              <div className="card">
                <h4>Does</h4>
                <ul>
                  <li>Read files and build a map in memory</li>
                  <li>Show every edge and the evidence behind it</li>
                  <li>Work offline as a single HTML file</li>
                  <li>Scan public GitHub repos when hosted scanning is on</li>
                </ul>
              </div>
            </Reveal>
            <Reveal delay={0.08}>
              <div className="card dont">
                <h4>Does not</h4>
                <ul>
                  <li>Run, install or build the code it scans</li>
                  <li>Predict real outages or claim something is safe</li>
                  <li>Send your uploaded files anywhere</li>
                  <li>Scan private repos or read folders from a website</li>
                </ul>
              </div>
            </Reveal>
          </div>
        </div>
      </section>

      <section className="cta-band">
        <div className="wrap">
          <Reveal>
            <h2>
              Map it{" "}
              <span className="metal">
                <span className="metal-inner">
                  <span className="metal-base" aria-hidden="true">before you break it.</span>
                  <MetallicPaint
                    text="before you break it."
                    fontFamily="'Bricolage Grotesque', 'Geist', sans-serif"
                    fontWeight={800}
                    color="#eaff4f"
                    backgroundColor="transparent"
                    speed={0.35}
                    dispersion={0.42}
                    scale={1}
                    mouseTilt={false}
                    style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
                  />
                </span>
              </span>
            </h2>
            <p>Free while it is built in the open. No account, no cookies, no analytics.</p>
            <div className="hero-ctas">
              <a className="btn" href="/app/" onClick={() => sounds.click()}>Open Faultline</a>
              <a className="btn alt" href="/setup" onClick={() => sounds.click()}>Run it on your machine</a>
            </div>
          </Reveal>
        </div>
      </section>

      <footer className="footer">
        <div className="wrap">
          <span>faultline. Read-only: it never executes scanned code, never runs npm install on it, and does not predict outages.</span>
          <nav aria-label="Footer">
            <a href="/">Home</a>
            <a href="/docs">Docs</a>
            <a href="https://github.com/cynox-66/faultline">GitHub</a>
            <a href="https://github.com/cynox-66/faultline/blob/main/PRIVACY.md">Privacy</a>
            <a href="https://github.com/cynox-66/faultline/blob/main/SECURITY.md">Security</a>
          </nav>
        </div>
      </footer>
    </>
  );
}

export default function App() {
  const lenis = useLenis();
  useUnlockAudio();

  // QA/deep-link hook: ?p=0..1 pins the hero scrub (handled in Hero).

  return (
    <>
      <Header />
      <main>
        <Hero />
        <Sections />
      </main>
    </>
  );
}
