import Cubes from './bits/Cubes';
import MetallicPaint from './bits/MetallicPaint';
import { useReveal } from './hooks';

function Reveal({ children, className = '', delay = 0 }: { children: React.ReactNode; className?: string; delay?: number }) {
  const ref = useReveal<HTMLDivElement>();
  return (
    <div ref={ref} className={`rv ${className}`} style={{ ['--d' as string]: `${delay}s` }}>
      {children}
    </div>
  );
}

function Logo() {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <g className="mk-half mk-tl">
        <path d="M8 2h16a6 6 0 0 1 6 6v4L2 20V8a6 6 0 0 1 6-6z" fill="#d9ff3f" />
        <path className="mk-crack" d="M30 12L2 20" stroke="#10140a" strokeWidth="1.6" fill="none" />
      </g>
      <g className="mk-half mk-br">
        <path d="M30 12L2 20v4a6 6 0 0 0 6 6h16a6 6 0 0 0 6-6V12z" fill="#24351a" />
      </g>
    </svg>
  );
}

function Header() {
  return (
    <header className="top">
      <div className="wrap">
        <a className="brand" href="/" aria-label="Faultgraph home">
          <Logo />
          faultgraph
        </a>
        <nav className="nav" aria-label="Sections">
          <a href="#ways">Ways to use</a>
          <a href="#maps">Two maps</a>
          <a href="/pricing">Pricing</a>
          <a href="/docs">Docs</a>
          <a href="/setup">AI tool setup</a>
          <a className="btn small" href="/app/">
            Open Faultgraph
          </a>
        </nav>
      </div>
    </header>
  );
}

function Metal({ text }: { text: string }) {
  return (
    <span className="metal">
      <span className="metal-base" aria-hidden="true">
        {text}
      </span>
      <MetallicPaint
        text={text}
        fontFamily="'Bricolage Grotesque', 'Geist', sans-serif"
        fontWeight={700}
        color="#eaff4f"
        backgroundColor="transparent"
        speed={0.35}
        dispersion={0.42}
        scale={1}
        mouseTilt={false}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
      />
    </span>
  );
}

function Hero() {
  return (
    <section className="hero">
      <div className="wrap">
        <Reveal>
          <span className="eyebrow">Read-only change maps</span>
        </Reveal>
        <Reveal delay={0.06}>
          <h1>
            Change one file.
            <br />
            <Metal text="See what moves." />
          </h1>
        </Reveal>
        <Reveal delay={0.12}>
          <p className="sub">
            Paste a GitHub link or scan a folder. Faultgraph maps what depends on what and answers one question:
            what can break if I change this?
          </p>
        </Reveal>
        <Reveal delay={0.18}>
          <div className="ctas">
            <a className="btn" href="/app/">
              Open Faultgraph
            </a>
            <a className="btn ghost" href="/setup">
              Run it on your machine
            </a>
          </div>
          <p className="fine">Runs in your browser. Read-only. Your uploaded files stay on your machine.</p>
        </Reveal>
        <Reveal delay={0.24}>
          <a className="shotwrap" href="/app/">
            <img
              src="/assets/app-code-map.png"
              alt="The Faultgraph workbench showing the codebase map for a selected file, with affected files grouped by impact and the reason for each."
              loading="lazy"
            />
          </a>
        </Reveal>
      </div>
    </section>
  );
}

const HOW = [
  {
    n: '01',
    title: 'Map every dependency.',
    body: 'Faultgraph reads your JS and TS files and draws who imports whom. Nothing installed, nothing run, nothing uploaded.',
  },
  {
    n: '02',
    title: 'One question, three plain answers.',
    body: 'Will break, check these, not affected. Every answer lists the files or services behind it, in plain language, with the reason on every row.',
  },
  {
    n: '03',
    title: 'Your code never leaves your machine.',
    body: 'One command scans a folder and opens the map locally. Or download the offline workbench as a single HTML file. No account, no cookies, no analytics.',
  },
];

function How() {
  return (
    <section className="section">
      <div className="wrap">
        <Reveal className="section-head">
          <span className="kicker">How it works</span>
          <h2>
            Built for the question you <em>actually ask.</em>
          </h2>
        </Reveal>
        <div className="grid three">
          {HOW.map((h, i) => (
            <Reveal key={h.n} delay={i * 0.06}>
              <div className="card">
                <span className="num">{h.n}</span>
                <h3>{h.title}</h3>
                <p>{h.body}</p>
              </div>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

function CubesPanel() {
  return (
    <section className="section">
      <div className="wrap">
        <Reveal className="section-head">
          <span className="kicker">Interactive</span>
          <h2>
            The map, <em>alive.</em>
          </h2>
          <p>Move your cursor across the field. This is the same reaction the workbench gives a change.</p>
        </Reveal>
        <Reveal>
          <div className="cubes-panel">
            <div className="cubes-head">
              <span className="t">dependency field</span>
              <span className="hint">hover to disturb</span>
            </div>
            <div className="cubes-body">
              <Cubes
                gridSize={9}
                maxAngle={48}
                radius={3.2}
                brush={1.2}
                edgeColor="#46552c"
                rippleColor="#d9ff3f"
                style={{ width: '100%', height: '100%' }}
              />
            </div>
          </div>
        </Reveal>
      </div>
    </section>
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
    code: 'npx github:cynox-66/faultgraph scan .',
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
    code: 'npx github:cynox-66/faultgraph serve',
    cta: ['Follow the setup', '/setup'],
  },
];

function Ways() {
  return (
    <section className="section" id="ways">
      <div className="wrap">
        <Reveal className="section-head">
          <span className="kicker">Ways to use</span>
          <h2>
            Start where your <em>code lives.</em>
          </h2>
        </Reveal>
        <div className="grid two">
          {WAYS.map((w, i) => (
            <Reveal key={w.n} delay={i * 0.05}>
              <div className="card">
                <span className="num">{w.n}</span>
                <h3>
                  {w.title}
                  <span className="tag">{w.tag}</span>
                </h3>
                <p>{w.body}</p>
                {w.code ? <p><code>{w.code}</code></p> : null}
                <a className="cta" href={w.cta[1]}>
                  {w.cta[0]}
                </a>
              </div>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

function Maps() {
  return (
    <section className="section" id="maps">
      <div className="wrap">
        <Reveal className="section-head">
          <span className="kicker">Two maps</span>
          <h2>
            Two maps, <em>one question.</em>
          </h2>
        </Reveal>
        <div className="grid two">
          <Reveal>
            <div className="card">
              <h3>Codebase map</h3>
              <p className="q">What can break if I change this file?</p>
              <p>
                Paste a public GitHub link or scan a folder. Faultgraph reads the JS and TS imports and answers in
                three buckets: will break, check these, not affected — each with a one-line why.
              </p>
              <p>
                It is a static import graph. It does not follow dynamic imports, bundler aliases or other
                languages, and says so in the coverage summary.
              </p>
            </div>
          </Reveal>
          <Reveal delay={0.06}>
            <div className="card">
              <h3>Service map</h3>
              <p className="q">What can break if I change this service?</p>
              <p>
                Explore the built-in sample system, or load your own dependency snapshot. Pick a change and see
                which services sit downstream, with the strongest path and the weakest link.
              </p>
              <p>
                Answers show simulated risk under stated rules. They are not outage predictions, and an empty
                result does not mean safe.
              </p>
            </div>
          </Reveal>
        </div>
      </div>
    </section>
  );
}

function Limits() {
  return (
    <section className="section">
      <div className="wrap">
        <Reveal className="section-head">
          <span className="kicker">Honest limits</span>
          <h2>
            What it will and <em>will not do.</em>
          </h2>
        </Reveal>
        <div className="grid two">
          <Reveal>
            <div className="card">
              <p className="dodont-cap">Does</p>
              <ul className="dodont">
                <li>Read files and build a map in memory</li>
                <li>Show every edge and the evidence behind it</li>
                <li>Work offline as a single HTML file</li>
                <li>Scan public GitHub repos when hosted scanning is on</li>
              </ul>
            </div>
          </Reveal>
          <Reveal delay={0.06}>
            <div className="card">
              <p className="dodont-cap">Does not</p>
              <ul className="dodont no">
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
  );
}

function Cta() {
  return (
    <section className="cta-band">
      <div className="wrap">
        <Reveal>
          <h2>
            Map it <Metal text="before you break it." />
          </h2>
          <p>Free while it is built in the open. No account, no cookies, no analytics.</p>
          <div className="ctas">
            <a className="btn" href="/app/">
              Open Faultgraph
            </a>
            <a className="btn ghost" href="/setup">
              Run it on your machine
            </a>
          </div>
        </Reveal>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="footer">
      <div className="wrap">
        <span>faultgraph. Read-only: it never executes scanned code, never runs npm install on it, and does not predict outages.</span>
        <nav aria-label="Footer">
          <a href="/">Home</a>
          <a href="/docs">Docs</a>
          <a href="https://github.com/cynox-66/faultgraph">GitHub</a>
          <a href="https://github.com/cynox-66/faultgraph/blob/main/PRIVACY.md">Privacy</a>
          <a href="https://github.com/cynox-66/faultgraph/blob/main/SECURITY.md">Security</a>
        </nav>
      </div>
    </footer>
  );
}

export default function App() {
  return (
    <>
      <Header />
      <main>
        <Hero />
        <How />
        <CubesPanel />
        <Ways />
        <Maps />
        <Limits />
        <Cta />
      </main>
      <Footer />
    </>
  );
}
