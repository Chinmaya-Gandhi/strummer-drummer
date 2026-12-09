import type { StepInfo } from '../audio/scheduler';
import type { VoiceId } from '../music/voices';

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Sizes a canvas for the screen's pixel density; returns the 2D context and CSS size. */
function fit(canvas: HTMLCanvasElement) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { g, w, h };
}

/** The listening orb: breathes with the input level, ripples on each strum. */
export class Orb {
  private level = 0;
  private ripples: { t0: number; s: number }[] = [];
  /** 0..1, how close we are to a lock. */
  progress = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {}

  setLevel(rms: number): void {
    const v = clamp((20 * Math.log10(rms + 1e-9) + 62) / 50, 0, 1);
    this.level = Math.max(v, this.level * 0.9);
  }

  onset(strength: number): void {
    this.ripples.push({ t0: performance.now(), s: clamp(strength, 0.2, 1) });
    if (this.ripples.length > 12) this.ripples.shift();
  }

  draw(): void {
    const { g, w, h } = fit(this.canvas);
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w, h) / 2 - 6;
    g.clearRect(0, 0, w, h);
    const now = performance.now();
    this.level *= 0.97;

    // Progress ring.
    g.lineWidth = 4;
    g.lineCap = 'round';
    g.strokeStyle = 'rgba(255,255,255,0.08)';
    g.beginPath();
    g.arc(cx, cy, R, 0, Math.PI * 2);
    g.stroke();
    if (this.progress > 0) {
      const grad = g.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, '#ffb347');
      grad.addColorStop(1, '#ff4f6d');
      g.strokeStyle = grad;
      g.beginPath();
      g.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * clamp(this.progress, 0, 1));
      g.stroke();
    }

    // Ripples.
    this.ripples = this.ripples.filter((r) => now - r.t0 < 900);
    for (const r of this.ripples) {
      const a = (now - r.t0) / 900;
      g.strokeStyle = `rgba(255,170,110,${(1 - a) * 0.55 * r.s})`;
      g.lineWidth = 2;
      g.beginPath();
      g.arc(cx, cy, R * (0.45 + 0.5 * a), 0, Math.PI * 2);
      g.stroke();
    }

    // Core.
    const core = R * (0.42 + 0.16 * this.level);
    const glow = g.createRadialGradient(cx, cy, core * 0.2, cx, cy, core * 1.6);
    glow.addColorStop(0, 'rgba(255,140,80,0.28)');
    glow.addColorStop(1, 'rgba(255,79,109,0)');
    g.fillStyle = glow;
    g.beginPath();
    g.arc(cx, cy, core * 1.6, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = 'rgba(30,22,38,0.92)';
    g.beginPath();
    g.arc(cx, cy, core, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = `rgba(255,179,71,${0.25 + 0.6 * this.level})`;
    g.lineWidth = 1.5;
    g.stroke();
  }
}

interface Row {
  color: string;
  voices: VoiceId[];
}

const ROWS: Row[] = [
  { color: '#ffd36b', voices: ['crash', 'ride', 'hatO', 'hatC', 'cajonTap', 'bongoMute'] },
  { color: '#ff6b8b', voices: ['snare', 'rim', 'clap', 'cajonSlap', 'bongoHi', 'tomHi'] },
  { color: '#ff9a4d', voices: ['kick', 'cajonBass', 'bongoLo', 'tomLo', 'congaLo'] },
  { color: '#4fe3c8', voices: ['shaker', 'tambourine', 'cowbell', 'clave', 'congaHi'] },
];

const ROW_OF = new Map<VoiceId, number>();
ROWS.forEach((r, i) => r.voices.forEach((v) => ROW_OF.set(v, i)));

/** The bar as a step grid, filling in as the drummer plays. */
export class GrooveView {
  private bar = NaN;
  private steps = 16;
  private spb = 4;
  private cur = -1;
  private cells = new Map<string, { vel: number; t: number }>();
  private prev = new Map<string, number>();

  constructor(private readonly canvas: HTMLCanvasElement) {}

  reset(): void {
    this.bar = NaN;
    this.cells.clear();
    this.prev.clear();
    this.cur = -1;
  }

  step(s: StepInfo): void {
    if (s.bar !== this.bar || s.step < this.cur) {
      this.prev = new Map([...this.cells].map(([k, v]) => [k, v.vel]));
      this.cells.clear();
      this.bar = s.bar;
    }
    this.steps = s.stepsPerBeat * s.beatsPerBar;
    this.spb = s.stepsPerBeat;
    this.cur = s.step;
    const now = performance.now();
    for (const h of s.hits) {
      const row = ROW_OF.get(h.voice);
      if (row === undefined) continue;
      const key = `${row}:${s.step}`;
      const old = this.cells.get(key);
      if (!old || old.vel < h.vel) this.cells.set(key, { vel: h.vel, t: now });
    }
  }

  draw(): void {
    const { g, w, h } = fit(this.canvas);
    g.clearRect(0, 0, w, h);
    const padX = 10;
    const padY = 12;
    const cw = (w - padX * 2) / this.steps;
    const rh = (h - padY * 2) / ROWS.length;
    const now = performance.now();

    for (let i = 0; i < this.steps; i++) {
      const x = padX + i * cw;
      if (i % this.spb === 0) {
        g.fillStyle = i === 0 ? 'rgba(255,179,71,0.10)' : 'rgba(255,255,255,0.045)';
        g.fillRect(x + 1, 4, Math.max(1, cw * this.spb - 2), h - 8);
      }
      if (i === this.cur) {
        g.fillStyle = 'rgba(255,255,255,0.10)';
        g.fillRect(x, 2, cw, h - 4);
      }
    }
    ROWS.forEach((row, r) => {
      const y = padY + r * rh + rh / 2;
      for (let i = 0; i < this.steps; i++) {
        const x = padX + i * cw + cw / 2;
        const key = `${r}:${i}`;
        const cell = this.cells.get(key);
        const ghost = this.prev.get(key);
        g.beginPath();
        if (cell) {
          const age = (now - cell.t) / 220;
          const pop = age < 1 ? 1 + 0.5 * (1 - age) : 1;
          const rad = Math.min(cw, rh) * (0.16 + 0.24 * cell.vel) * pop;
          g.fillStyle = row.color;
          g.shadowColor = row.color;
          g.shadowBlur = age < 1 ? 14 : 0;
          g.arc(x, y, rad, 0, Math.PI * 2);
          g.fill();
          g.shadowBlur = 0;
        } else if (ghost !== undefined && i > this.cur) {
          g.fillStyle = row.color + '33';
          g.arc(x, y, Math.min(cw, rh) * (0.12 + 0.18 * ghost), 0, Math.PI * 2);
          g.fill();
        } else {
          g.fillStyle = 'rgba(255,255,255,0.07)';
          g.arc(x, y, 1.6, 0, Math.PI * 2);
          g.fill();
        }
      }
    });
  }
}

/** The beat lights: "1" is bigger. */
export class BeatDots {
  private n = 0;
  private dots: HTMLElement[] = [];

  constructor(private readonly el: HTMLElement) {}

  setBeats(n: number): void {
    if (n === this.n) return;
    this.n = n;
    this.el.replaceChildren();
    this.dots = Array.from({ length: n }, (_, i) => {
      const d = document.createElement('span');
      d.className = i === 0 ? 'beat one' : 'beat';
      this.el.append(d);
      return d;
    });
  }

  light(beat: number): void {
    this.dots.forEach((d, i) => d.classList.toggle('on', i === beat));
  }

  clear(): void {
    this.dots.forEach((d) => d.classList.remove('on'));
  }
}
