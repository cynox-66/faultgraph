import { useEffect, useRef, type ReactNode } from 'react';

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
  float fold = pow(smoothstep(0.28, 0.95, f), 2.4);
  float sheen = pow(smoothstep(0.5, 0.98, f), 5.0) * 0.55;
  vec3 burgundy = vec3(0.427, 0.0, 0.102);
  vec3 col = burgundy * fold * 0.85 + burgundy * sheen;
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
/* Animated logotype: masked letter rise + burgundy fault slash        */
/* ------------------------------------------------------------------ */
function Logotype() {
  const word = 'faultgraph';
  return (
    <div className="logo-lockup" role="img" aria-label="faultgraph">
      <h1 className="logo" aria-hidden="true">
        {word.split('').map((ch, i) => (
          <span className="logo-mask" key={i}>
            <span className="logo-letter" style={{ animationDelay: `${120 + i * 55}ms` }}>{ch}</span>
          </span>
        ))}
        <svg className="logo-slash" viewBox="0 0 620 130" aria-hidden="true" preserveAspectRatio="none">
          <line x1="618" y1="6" x2="2" y2="124" />
        </svg>
      </h1>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Scroll cue                                                          */
/* ------------------------------------------------------------------ */
function ScrollCue() {
  return (
    <div className="cue" aria-hidden="true">
      <span className="cue-line" />
    </div>
  );
}

function Section({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <section className={`band ${className}`}><div className="wrap">{children}</div></section>;
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */
export default function App() {
  return (
    <div className="page">
      <header className="top">
        <a className="top-brand" href="/">faultgraph<span className="top-slash" aria-hidden="true" /></a>
        <nav className="top-nav" aria-label="Main">
          <a href="/maps">Maps</a>
          <a href="/docs">Docs</a>
          <a href="/pricing">Pricing</a>
          <a href="https://github.com/cynox-66/faultgraph" target="_blank" rel="noreferrer">GitHub</a>
          <a className="top-cta" href="/app/">Open the app</a>
        </nav>
      </header>

      <main>
        {/* ------------------------------------------------------ hero */}
        <section className="hero">
          <Silk />
          <div className="wrap hero-in">
            <p className="hero-kicker"><span className="hero-pill">Open-source code intelligence</span></p>
            <Logotype />
            <p className="hero-line">Every change has a blast radius. See yours.</p>
            <div className="hero-cta">
              <a className="btn" href="/app/">Open the workbench</a>
              <a className="btn-text" href="https://github.com/cynox-66/faultgraph" target="_blank" rel="noreferrer">Star on GitHub</a>
            </div>
          </div>
          <div className="ghost" aria-hidden="true">faultgraph</div>
          <ScrollCue />
        </section>

        {/* -------------------------------------------- editorial line */}
        <Section className="statement">
          <p className="big">
            Faultgraph reads your codebase and shows what a change will break,
            what needs a look, and what is provably safe. Before review.
            Before the agent touches it.
          </p>
          <p className="big-sub">
            <a href="/how-it-works">How it works</a>
          </p>
        </Section>
      </main>

      <footer className="foot">
        <div className="wrap foot-in">
          <p className="foot-note">Read-only. It never executes scanned code and never sends your source anywhere.</p>
          <nav className="foot-links" aria-label="Footer">
            <a href="/maps">Maps</a>
            <a href="/how-it-works">How it works</a>
            <a href="/docs">Docs</a>
            <a href="/pricing">Pricing</a>
            <a href="/setup">AI tool setup</a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
