import { RealFFT, hann } from './fft';

/**
 * Note starts that the strum detector (spectral flux) misses.
 *
 * A voice, a flute or a whistle starts most notes too softly for it: a sung
 * syllable or a tongued note only rises in level over 20–60 ms, and notes
 * joined without a new attack only change pitch. These detectors find both.
 * Strummed chords have no single pitch, so the pitch detector stays quiet on a
 * guitar, and its level rises coincide with strums already found.
 */

export interface PitchFrame {
  /** Context time (s) of the frame's centre. */
  time: number;
  /** Strongest harmonic pitch, as a (fractional) MIDI note number. */
  midi: number;
  /** Share of the spectrum's peaks that are harmonics of that pitch, 0..1. Low for chords and noise. */
  harm: number;
  /** Level of 80 Hz – 5 kHz, in dB. */
  db: number;
}

export interface MelodicOnset {
  time: number;
  /** On the onset picker's scale (spectral flux of a clear strum is ~0.1–0.5). */
  strength: number;
  kind: 'pitch' | 'level';
}

const GAMMA = 1000;
const F0_MIN = 70;
const F0_MAX = 1400;
/** Pitch candidates per octave (20 cents apart). */
const STEPS = 60;
const MAX_HARM = 10;
const TOP_HZ = 5000;
/** Harmonic weights fall off like this, so a pitch an octave too low loses. */
const HARM_DECAY = 0.84;

/**
 * Pitch by subharmonic summation on a longer frame than the onset analysis
 * uses, so that low voices are resolved.
 */
export class PitchTracker {
  readonly size: number;
  private readonly sr: number;
  private readonly fft: RealFFT;
  private readonly window: Float32Array;
  private readonly buf: Float32Array;
  private readonly A: Float32Array;
  private readonly kTop: number;
  private readonly k80: number;
  /** Fractional bin of each candidate's harmonics, MAX_HARM per candidate (0 = unused). */
  private readonly harmBins: Float32Array;
  private readonly nCand: number;
  private readonly scores: Float32Array;

  constructor(sampleRate: number, size: number) {
    this.sr = sampleRate;
    this.size = size;
    this.fft = new RealFFT(size);
    this.window = hann(size);
    this.buf = new Float32Array(size);
    this.A = new Float32Array(size / 2 + 1);
    const bin = (f: number) => (f * size) / sampleRate;
    this.kTop = Math.min(size / 2 - 2, Math.floor(bin(Math.min(TOP_HZ, 0.45 * sampleRate))));
    this.k80 = Math.max(2, Math.round(bin(80)));
    this.nCand = Math.floor(STEPS * Math.log2(F0_MAX / F0_MIN)) + 1;
    this.harmBins = new Float32Array(this.nCand * MAX_HARM);
    this.scores = new Float32Array(this.nCand);
    for (let c = 0; c < this.nCand; c++) {
      const f0 = F0_MIN * 2 ** (c / STEPS);
      for (let h = 1; h <= MAX_HARM; h++) {
        const x = bin(h * f0);
        this.harmBins[c * MAX_HARM + h - 1] = x < this.kTop ? x : 0;
      }
    }
  }

  /** Analyses `size` samples of `ring` from `start` (wrapped by `mask`). */
  analyze(ring: Float32Array, start: number, mask: number, time: number): PitchFrame {
    const { size: N, window, buf, A, kTop, k80, harmBins, nCand } = this;
    for (let i = 0; i < N; i++) buf[i] = ring[(start + i) & mask] * window[i];
    const mag = this.fft.forward(buf);
    const scale = 4 / N;
    let e = 0;
    let maxA = 0;
    for (let k = 0; k <= kTop + 1; k++) {
      const v = mag[k] * scale;
      A[k] = Math.log1p(GAMMA * v);
      if (k >= k80 && k <= kTop) {
        e += v * v;
        if (A[k] > maxA) maxA = A[k];
      }
    }
    const db = 10 * Math.log10(e + 1e-12);

    // Subharmonic summation over the candidates.
    const S = this.scores;
    let best = 0;
    for (let c = 0; c < nCand; c++) {
      let s = 0;
      let w = 1;
      const base = c * MAX_HARM;
      for (let h = 0; h < MAX_HARM; h++) {
        const x = harmBins[base + h];
        if (x === 0) break;
        const i0 = x | 0;
        const fr = x - i0;
        s += w * (A[i0] * (1 - fr) + A[i0 + 1] * fr);
        w *= HARM_DECAY;
      }
      S[c] = s;
      if (s > S[best]) best = c;
    }
    let cb = best;
    if (best > 0 && best < nCand - 1) {
      const den = S[best - 1] - 2 * S[best] + S[best + 1];
      if (den < 0) cb = best + Math.max(-0.5, Math.min(0.5, (0.5 * (S[best - 1] - S[best + 1])) / den));
    }
    const f0 = F0_MIN * 2 ** (cb / STEPS);

    // Harmonicity: how much of the peak content sits on f0's harmonics.
    const floor = Math.max(0.5, maxA - 4);
    const isPeak = (k: number) => A[k] > floor && A[k] > A[k - 1] && A[k] >= A[k + 1];
    let peaks = 0;
    for (let k = k80; k < kTop; k++) if (isPeak(k)) peaks += A[k];
    let onHarm = 0;
    for (let h = 1; h <= 12; h++) {
      const k = Math.round((h * f0 * N) / this.sr);
      if (k + 1 >= kTop) break;
      let m = 0;
      for (let j = Math.max(k80, k - 1); j <= k + 1; j++) if (isPeak(j)) m = Math.max(m, A[j]);
      onHarm += m;
    }
    return { time, midi: 69 + 12 * Math.log2(f0 / 440), harm: peaks > 0 ? Math.min(1, onHarm / peaks) : 0, db };
  }
}

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[s.length >> 1] : 0;
};

/** Pitch distance ignoring octaves (a pitch read an octave off is the same note). */
export const pitchClassDistance = (a: number, b: number) => {
  const d = Math.abs(a - b) % 12;
  return Math.min(d, 12 - d);
};

/**
 * Notes joined without a new attack: a held pitch, then a different held
 * pitch. Compares the pitch over ~43 ms before a short gap with the ~43 ms
 * after it; both must be steady (vibrato is fine) and clearly a single pitch.
 */
export class NoteChangeDetector {
  private readonly hist: PitchFrame[] = [];
  private readonly na: number;
  private readonly nb: number;
  private readonly gap: number;
  private last = -Infinity;
  private loud = -Infinity;
  private readonly fall: number;
  minJump = 0.75;
  maxSpread = 0.45;
  minHarm = 0.55;

  constructor(frameSec: number) {
    this.na = Math.max(3, Math.round(0.043 / frameSec));
    this.nb = this.na;
    this.gap = Math.max(1, Math.round(0.021 / frameSec));
    // The loudness reference falls by 6 dB a second.
    this.fall = 6 * frameSec;
  }

  reset(): void {
    this.hist.length = 0;
    this.last = -Infinity;
  }

  push(p: PitchFrame): MelodicOnset | null {
    const { hist, na, nb, gap } = this;
    hist.push(p);
    if (hist.length > na + gap + nb) hist.shift();
    this.loud = Math.max(p.db, this.loud - this.fall);
    if (hist.length < na + gap + nb) return null;
    const ok = (q: PitchFrame) => q.harm >= this.minHarm && q.db > this.loud - 30 && q.db > -85;
    const A = hist.slice(0, na);
    const B = hist.slice(na + gap);
    if (!A.every(ok) || !B.every(ok)) return null;
    const mA = median(A.map((q) => q.midi));
    const mB = median(B.map((q) => q.midi));
    const spread = (w: PitchFrame[], m: number) => Math.max(...w.map((q) => pitchClassDistance(q.midi, m)));
    if (spread(A, mA) > this.maxSpread || spread(B, mB) > this.maxSpread) return null;
    const jump = pitchClassDistance(mA, mB);
    if (jump < this.minJump) return null;
    // The note changed where the pitch crossed halfway (octave errors aside).
    const target = mA + (((mB - mA + 6) % 12) + 12) % 12 - 6;
    const mid = (mA + target) / 2;
    let time = hist[na].time;
    for (let i = na - 2; i < na + gap + 1; i++) {
      const a = hist[i].midi;
      const b = hist[i + 1].midi;
      if ((a - mid) * (b - mid) <= 0 && Math.abs(b - a) < 6) {
        time = hist[i].time + (hist[i + 1].time - hist[i].time) * (Math.abs(a - mid) / Math.max(1e-6, Math.abs(b - a)));
        break;
      }
    }
    if (time - this.last < 0.09) return null;
    this.last = time;
    const level = Math.max(0, Math.min(1, (median(B.map((q) => q.db)) - (this.loud - 30)) / 30));
    return { time, strength: (0.07 + 0.025 * Math.min(4, jump)) * (0.5 + 0.5 * level), kind: 'pitch' };
  }
}

/**
 * Notes that start with a rise in level: sung syllables, tongued or re-blown
 * notes, hummed pulses. A rise of 6 dB or more within ~32 ms, peak-picked.
 */
export class LevelRiseDetector {
  private readonly cap = 32;
  private readonly t = new Float64Array(32);
  private readonly db = new Float32Array(32);
  private readonly rise = new Float32Array(32);
  private n = 0;
  private last = -Infinity;
  private loud = -Infinity;
  private readonly lag: number;
  private readonly half = 3;
  private readonly fall: number;
  minRise = 6;

  constructor(fps: number) {
    this.lag = Math.max(3, Math.round(0.032 * fps));
    this.fall = 6 / fps;
  }

  reset(): void {
    this.n = 0;
    this.last = -Infinity;
  }

  push(time: number, db: number): MelodicOnset | null {
    const { cap, lag, half } = this;
    const i = this.n % cap;
    this.t[i] = time;
    this.db[i] = db;
    let mn = Infinity;
    for (let j = 1; j <= lag && this.n - j >= 0; j++) mn = Math.min(mn, this.db[(this.n - j) % cap]);
    this.rise[i] = this.n > 0 ? Math.max(0, db - mn) : 0;
    this.loud = Math.max(db, this.loud - this.fall);
    this.n++;
    const c = this.n - 1 - half;
    if (c < lag + half) return null;
    const at = (j: number) => this.rise[j % cap];
    const r = at(c);
    if (r < this.minRise) return null;
    const lvl = this.db[c % cap];
    if (lvl < this.loud - 40 || lvl < -85) return null;
    for (let j = c - half; j <= c + half; j++) if (j !== c && at(j) > r) return null;
    // The note started where the level had climbed a third of the way.
    const base = lvl - r;
    let k = c;
    while (k > c - lag && this.db[(k - 1) % cap] > base + r / 3) k--;
    const tOn = this.t[k % cap];
    if (tOn - this.last < 0.06) return null;
    this.last = tOn;
    return { time: tOn, strength: Math.min(0.32, 0.04 + 0.009 * r), kind: 'level' };
  }
}
