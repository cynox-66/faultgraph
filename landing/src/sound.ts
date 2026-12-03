// Subtle synthesized UI sounds (Web Audio, no assets, no network).
// Off until the first user gesture; a visible toggle controls it after that.

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let muted = typeof localStorage !== 'undefined' && localStorage.getItem('faultgraph-muted') === '1';
let unlocked = false;

function ensureCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (!ctx) {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = 0.5;
    master.connect(ctx.destination);
  }
  if (ctx.state === 'suspended') void ctx.resume();
  return ctx;
}

export function unlockAudio(): void {
  if (unlocked) return;
  unlocked = true;
  ensureCtx();
}

export function isMuted(): boolean {
  return muted;
}

export function setMuted(next: boolean): void {
  muted = next;
  try {
    localStorage.setItem('faultgraph-muted', next ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function blip(freqFrom: number, freqTo: number, durationMs: number, gainValue: number, type: OscillatorType = 'sine'): void {
  if (muted || !unlocked) return;
  const ac = ensureCtx();
  if (!ac || !master) return;
  const t0 = ac.currentTime;
  const osc = ac.createOscillator();
  const gain = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freqFrom, t0);
  osc.frequency.exponentialRampToValueAtTime(Math.max(1, freqTo), t0 + durationMs / 1000);
  gain.gain.setValueAtTime(gainValue, t0);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + durationMs / 1000);
  osc.connect(gain);
  gain.connect(master);
  osc.start(t0);
  osc.stop(t0 + durationMs / 1000 + 0.02);
}

function noiseSweep(durationMs: number, gainValue: number, fromHz: number, toHz: number): void {
  if (muted || !unlocked) return;
  const ac = ensureCtx();
  if (!ac || !master) return;
  const t0 = ac.currentTime;
  const len = Math.floor((ac.sampleRate * durationMs) / 1000);
  const buffer = ac.createBuffer(1, len, ac.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const src = ac.createBufferSource();
  src.buffer = buffer;
  const filter = ac.createBiquadFilter();
  filter.type = 'bandpass';
  filter.Q.value = 1.2;
  filter.frequency.setValueAtTime(fromHz, t0);
  filter.frequency.exponentialRampToValueAtTime(toHz, t0 + durationMs / 1000);
  const gain = ac.createGain();
  gain.gain.setValueAtTime(gainValue, t0);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + durationMs / 1000);
  src.connect(filter);
  filter.connect(gain);
  gain.connect(master);
  src.start(t0);
}

export const sounds = {
  hover(): void {
    blip(1500, 1100, 35, 0.015);
  },
  click(): void {
    blip(700, 420, 70, 0.05);
  },
  scene(): void {
    noiseSweep(320, 0.06, 240, 1400);
    blip(160, 90, 220, 0.05);
  },
  settle(): void {
    blip(90, 60, 260, 0.07);
    noiseSweep(180, 0.03, 900, 300);
  },
};
