import { ComplexFFT, hann, splitPair } from './fft';

/** The speaker feed is cross-correlated with the microphone at about this rate. */
const GCC_RATE = 12000;
/** Longest speaker-to-microphone delay looked for, in seconds. */
const MAX_DELAY_SEC = 0.5;
/** Microphone stretch correlated each time (at GCC_RATE), and the transform size. */
const GCC_WIN = 8192;
const GCC_FFT = 16384;
const GCC_EVERY_SEC = 0.5;
/** A correlation peak this many times the noise around it is the delay. */
const GCC_CLEAR = 10;
/** Seconds over which the speaker-to-microphone response is averaged. */
const RESPONSE_SEC = 2;
/** How long the room keeps ringing after a hit, in seconds (to -60 dB). */
const TAIL_SEC = 0.3;
/** The echo the listener ignores: its predicted power, times this. */
const MARGIN = 2;
/** Of the predicted echo, the part assumed left in the recording after subtracting it. */
const RESIDUAL = 0.25;
/** The recording turns what is left of the echo down by this much at most (power, -15 dB): a loud phone speaker distorts, and that part only turning down removes. */
const GAIN_FLOOR = 0.03;
/**
 * The listener's floor, over the predicted echo after the recording's gain:
 * what the cleaning may have left of the echo in that frame, with room to spare.
 */
const LEFT = 0.5;
const SLOTS = 8;

/**
 * Takes the app's own sound out of what the microphone hears.
 *
 * Through a phone's speaker the drums reach the microphone louder than the
 * player. Heard as playing, they keep the drums going for ever (the player
 * never seems to stop), give the beat follower the drums' own hits to follow,
 * and end up in the recording of the player.
 *
 * The app knows what it plays (the speaker feed), so:
 * 1. It finds how long sound takes from the speaker back to the microphone
 *    by cross-correlating the two (GCC-PHAT on a 12 kHz copy). The count-in's
 *    ticks give it before the drums start.
 * 2. Per frequency bin it learns how the speaker comes back (a response
 *    averaged over a few seconds). The player's sound has nothing in common
 *    with the drums' waveform, so it averages out of that, however well the
 *    strums line up with the beat.
 * 3. Per frame it predicts the echo. The listener ignores whatever lies under
 *    that prediction (`floorAt`, used by FeatureExtractor), and the cleaned
 *    audio, for the recording, has the prediction subtracted and the rest of
 *    the echo turned down.
 * With headphones nothing comes back, the response stays near zero, and the
 * audio passes through unchanged (one frame later).
 *
 * Frames are the FeatureExtractor's: the same size, a quarter-frame hop, on
 * the same grid, so that frame j of the cleaned audio has floor j.
 */
export class EchoCanceller {
  readonly sampleRate: number;
  readonly frameSize: number;
  readonly hop: number;
  /** Speaker-to-microphone delay in samples (a guess until `found`). */
  delay: number;
  /** True once the delay was measured from the sound itself. */
  found = false;
  /** How clear the last measurement was (correlation peak over noise). */
  confidence = 0;
  /** Context frame of the first sample `process` returned last. */
  outFrame = 0;
  /** Called when the delay is measured or changes (seconds, confidence). */
  onDelay: (sec: number, confidence: number) => void = () => {};

  private readonly bins: number;
  private readonly win: Float32Array;
  private readonly fft: ComplexFFT;
  private readonly re: Float64Array;
  private readonly im: Float64Array;
  private readonly yr: Float64Array;
  private readonly yi: Float64Array;
  private readonly xr: Float64Array;
  private readonly xi: Float64Array;
  private readonly sxyR: Float64Array;
  private readonly sxyI: Float64Array;
  private readonly sxx: Float64Array;
  private readonly syy: Float64Array;
  private readonly hold: Float64Array;
  private readonly h2: Float64Array;
  private readonly gain: Float64Array;
  private readonly echoPow: Float64Array;
  private readonly lambda: number;
  private readonly holdDecay: number;
  private readonly mic: Float32Array;
  private readonly spk: Float32Array;
  private readonly ola: Float32Array;
  private readonly mask: number;
  private written = 0;
  private nextStart = 0;
  private baseFrame = NaN;
  private readonly floors: Float32Array[];
  private readonly floorIdx = new Float64Array(SLOTS).fill(-1);
  private readonly floorOn = new Uint8Array(SLOTS);

  private readonly dec: number;
  private readonly decRate: number;
  private readonly tauMax: number;
  private readonly dMic: Float32Array;
  private readonly dSpk: Float32Array;
  private readonly dMask: number;
  private dW = 0;
  private accM = 0;
  private accS = 0;
  private accN = 0;
  private spkLoudAt = -Infinity;
  private nextGcc: number;
  private readonly gfft: ComplexFFT;
  private readonly gRe: Float64Array;
  private readonly gIm: Float64Array;
  private readonly gAr: Float64Array;
  private readonly gAi: Float64Array;
  private readonly gBr: Float64Array;
  private readonly gBi: Float64Array;
  private readonly avgR: Float64Array;
  private readonly avgI: Float64Array;
  private gccRuns = 0;
  private pending: number | null = null;
  /** GCC runs in a row (with the speaker playing) that found nothing. */
  private misses = 0;

  constructor(sampleRate: number, frameSize: number) {
    this.sampleRate = sampleRate;
    this.frameSize = frameSize;
    this.hop = frameSize / 4;
    const N = frameSize;
    this.bins = N / 2 + 1;
    this.win = hann(N);
    this.fft = new ComplexFFT(N);
    this.re = new Float64Array(N);
    this.im = new Float64Array(N);
    const b = () => new Float64Array(this.bins);
    this.yr = b();
    this.yi = b();
    this.xr = b();
    this.xi = b();
    this.sxyR = b();
    this.sxyI = b();
    this.sxx = b();
    this.syy = b();
    this.hold = b();
    this.h2 = b();
    this.gain = b();
    this.echoPow = b();
    this.lambda = Math.exp(-this.hop / (RESPONSE_SEC * sampleRate));
    this.holdDecay = Math.pow(10, (-6 * this.hop) / (TAIL_SEC * sampleRate));
    let size = 1;
    while (size < (MAX_DELAY_SEC + 0.3) * sampleRate + 4 * N) size <<= 1;
    this.mic = new Float32Array(size);
    this.spk = new Float32Array(size);
    this.ola = new Float32Array(size);
    this.mask = size - 1;
    this.floors = Array.from({ length: SLOTS }, () => new Float32Array(this.bins));
    this.delay = Math.round(0.1 * sampleRate);

    this.dec = Math.max(1, Math.round(sampleRate / GCC_RATE));
    this.decRate = sampleRate / this.dec;
    this.tauMax = Math.ceil(MAX_DELAY_SEC * this.decRate);
    let dSize = 1;
    while (dSize < GCC_WIN + this.tauMax + GCC_EVERY_SEC * this.decRate * 2) dSize <<= 1;
    this.dMic = new Float32Array(dSize);
    this.dSpk = new Float32Array(dSize);
    this.dMask = dSize - 1;
    this.nextGcc = GCC_WIN + this.tauMax;
    this.gfft = new ComplexFFT(GCC_FFT);
    this.gRe = new Float64Array(GCC_FFT);
    this.gIm = new Float64Array(GCC_FFT);
    const g = () => new Float64Array(GCC_FFT / 2 + 1);
    this.gAr = g();
    this.gAi = g();
    this.gBr = g();
    this.gBi = g();
    this.avgR = g();
    this.avgI = g();
  }

  /** A guess of the delay (seconds), used until it is measured. */
  hint(sec: number): void {
    if (this.found || !(sec > 0)) return;
    const d = Math.round(Math.min(MAX_DELAY_SEC, sec) * this.sampleRate);
    if (Math.abs(d - this.delay) > 2) this.setDelay(d);
  }

  /**
   * Push microphone and speaker-feed samples (the same frames, the first at
   * context frame `startFrame`). Returns the cleaned microphone samples that
   * became ready, starting at context frame `outFrame`.
   */
  process(mic: Float32Array, spk: Float32Array, startFrame: number): Float32Array {
    if (Number.isNaN(this.baseFrame)) this.baseFrame = startFrame - this.written;
    if (Math.abs(startFrame - (this.baseFrame + this.written)) > 1) this.baseFrame = startFrame - this.written;
    const n = mic.length;
    let peak = 0;
    for (let i = 0; i < n; i++) {
      const p = (this.written + i) & this.mask;
      const m = mic[i];
      const s = spk[i];
      this.mic[p] = m;
      this.spk[p] = s;
      const a = s < 0 ? -s : s;
      if (a > peak) peak = a;
      this.accM += m;
      this.accS += s;
      if (++this.accN === this.dec) {
        const q = this.dW & this.dMask;
        this.dMic[q] = this.accM / this.dec;
        this.dSpk[q] = this.accS / this.dec;
        this.dW++;
        this.accM = 0;
        this.accS = 0;
        this.accN = 0;
      }
    }
    this.written += n;
    if (peak > 1e-4) this.spkLoudAt = this.dW;

    const H = this.hop;
    const frames = Math.max(0, Math.floor((this.written - this.frameSize - this.nextStart) / H) + 1);
    const out = new Float32Array(frames * H);
    this.outFrame = this.baseFrame + this.nextStart;
    for (let f = 0; f < frames; f++) {
      const p = this.nextStart;
      this.frame(p);
      for (let i = 0; i < H; i++) {
        const q = (p + i) & this.mask;
        out[f * H + i] = this.ola[q];
        this.ola[q] = 0;
      }
      this.nextStart += H;
    }

    if (this.dW >= this.nextGcc) {
      this.nextGcc = this.dW + Math.round(GCC_EVERY_SEC * this.decRate);
      // Only while the speaker has been playing within the stretch looked at.
      if (this.dW - this.spkLoudAt < GCC_WIN) this.gcc();
    }
    return out;
  }

  /**
   * The predicted echo for the analysis frame starting at context frame
   * `start`, as magnitudes scaled like FeatureExtractor's (null: none).
   */
  floorAt(start: number): Float32Array | null {
    const j = Math.round((start - this.baseFrame) / this.hop);
    const s = ((j % SLOTS) + SLOTS) % SLOTS;
    return this.floorIdx[s] === j && this.floorOn[s] ? this.floors[s] : null;
  }

  private setDelay(d: number): void {
    this.delay = d;
    // The response was learned for the old delay.
    this.sxyR.fill(0);
    this.sxyI.fill(0);
    this.sxx.fill(0);
    this.syy.fill(0);
    this.hold.fill(0);
  }

  private frame(p: number): void {
    const N = this.frameSize;
    const { win, re, im, mic, spk, mask } = this;
    const d = this.delay;
    for (let i = 0; i < N; i++) {
      re[i] = mic[(p + i) & mask] * win[i];
      const q = p - d + i;
      im[i] = q >= 0 ? spk[q & mask] * win[i] : 0;
    }
    this.fft.forward(re, im);
    const { yr, yi, xr, xi, sxyR, sxyI, sxx, syy, hold, h2, gain } = this;
    splitPair(re, im, yr, yi, xr, xi);
    const B = this.bins;

    let sum = 0;
    for (let k = 0; k < B; k++) sum += sxx[k];
    const reg = 1e-6 * (sum / B) + 1e-12;
    for (let k = 0; k < B; k++) {
      const px = xr[k] * xr[k] + xi[k] * xi[k];
      hold[k] = Math.max(px, this.holdDecay * hold[k]);
      const den = sxx[k] + reg;
      h2[k] = (sxyR[k] * sxyR[k] + sxyI[k] * sxyI[k]) / (den * den);
    }

    // The predicted echo (from what was learned before this frame), and the
    // cleaned frame. Until the echo is measured there is none to take out.
    const on = this.found;
    const echoPow = this.echoPow;
    for (let k = 0; k < B; k++) {
      const den = sxx[k] + reg;
      const coh = (sxyR[k] * sxyR[k] + sxyI[k] * sxyI[k]) / (den * (syy[k] + reg));
      // Neighbouring bins too: the response is known only roughly. Where the
      // microphone has nothing in common with the speaker, there is no echo to speak of.
      const hs = Math.max(h2[k], k > 0 ? h2[k - 1] : 0, k < B - 1 ? h2[k + 1] : 0);
      const echo = on ? MARGIN * hs * hold[k] * Math.min(1, coh / 0.05) : 0;
      echoPow[k] = echo;
      // Subtract the predicted echo where it is clearly there, then turn down what is left of it.
      const w = on ? Math.min(1, coh / 0.1) : 0;
      const hr = sxyR[k] / den;
      const hi = sxyI[k] / den;
      const zr = yr[k] - w * (hr * xr[k] - hi * xi[k]);
      const zi = yi[k] - w * (hr * xi[k] + hi * xr[k]);
      const pz = zr * zr + zi * zi;
      const g = echo > 0 ? (pz > 0 ? Math.max(GAIN_FLOOR, 1 - (RESIDUAL * echo) / pz) : GAIN_FLOOR) : 1;
      gain[k] = Math.sqrt(g);
      re[k] = zr;
      im[k] = zi;
    }

    // Then learn from this frame.
    const lam = this.lambda;
    for (let k = 0; k < B; k++) {
      const Yr = yr[k];
      const Yi = yi[k];
      const Xr = xr[k];
      const Xi = xi[k];
      sxyR[k] = lam * sxyR[k] + (Yr * Xr + Yi * Xi);
      sxyI[k] = lam * sxyI[k] + (Yi * Xr - Yr * Xi);
      sxx[k] = lam * sxx[k] + Xr * Xr + Xi * Xi;
      syy[k] = lam * syy[k] + Yr * Yr + Yi * Yi;
    }

    // Back to audio: smooth the gains a little across frequency (less warble), invert, overlap-add.
    // The listener ignores what the echo may have left in that audio (its floor).
    const j = p / this.hop;
    const slot = j % SLOTS;
    const fl = this.floors[slot];
    const scale = 4 / N;
    let any = 0;
    let prev = gain[0];
    for (let k = 0; k < B; k++) {
      const next = k < B - 1 ? gain[k + 1] : gain[k];
      const g = 0.25 * prev + 0.5 * gain[k] + 0.25 * next;
      prev = gain[k];
      re[k] *= g;
      im[k] *= g;
      const m = Math.sqrt(LEFT * g * g * echoPow[k]) * scale;
      fl[k] = m;
      if (m > any) any = m;
    }
    this.floorIdx[slot] = j;
    this.floorOn[slot] = any > 1e-7 ? 1 : 0;
    im[0] = 0;
    im[N / 2] = 0;
    for (let k = 1; k < N / 2; k++) {
      re[N - k] = re[k];
      im[N - k] = -im[k];
    }
    this.fft.inverse(re, im);
    const ola = this.ola;
    // Hann in and out at a quarter-frame hop add up to 1.5.
    for (let i = 0; i < N; i++) ola[(p + i) & mask] += (re[i] * win[i]) / 1.5;
  }

  /** Finds the delay: the peak of the phase-weighted cross-correlation of microphone and speaker. */
  private gcc(): void {
    const L = GCC_FFT;
    const W = GCC_WIN;
    const T = this.tauMax;
    const { gRe, gIm, dMic, dSpk, dMask } = this;
    gRe.fill(0);
    gIm.fill(0);
    const end = this.dW;
    // Microphone: the last W samples, placed after T zeros. Speaker: the last W + T samples.
    const ramp = 256;
    for (let i = 0; i < W; i++) {
      const t = (end - W + i) & dMask;
      const taper = i < ramp ? i / ramp : i >= W - ramp ? (W - 1 - i) / ramp : 1;
      gRe[T + i] = dMic[t] * taper;
    }
    for (let i = 0; i < W + T; i++) gIm[i] = dSpk[(end - W - T + i) & dMask];
    this.gfft.forward(gRe, gIm);
    const { gAr, gAi, gBr, gBi, avgR, avgI } = this;
    splitPair(gRe, gIm, gAr, gAi, gBr, gBi);
    const lo = Math.ceil((150 * L) / this.decRate);
    const hi = Math.floor(0.45 * L);
    const keep = this.gccRuns === 0 ? 0 : 0.5;
    for (let k = 0; k <= L / 2; k++) {
      let cr = 0;
      let ci = 0;
      if (k >= lo && k <= hi) {
        const r = gAr[k] * gBr[k] + gAi[k] * gBi[k];
        const i = gAi[k] * gBr[k] - gAr[k] * gBi[k];
        const m = Math.hypot(r, i);
        if (m > 1e-20) {
          // Mostly whitened (PHAT), so every band counts, with a little weight left on the loud ones.
          const s = 1 / Math.pow(m, 0.8);
          cr = r * s;
          ci = i * s;
        }
      }
      avgR[k] = keep * avgR[k] + (1 - keep) * cr;
      avgI[k] = keep * avgI[k] + (1 - keep) * ci;
    }
    this.gccRuns++;
    for (let k = 0; k <= L / 2; k++) {
      gRe[k] = avgR[k];
      gIm[k] = avgI[k];
    }
    for (let k = 1; k < L / 2; k++) {
      gRe[L - k] = avgR[k];
      gIm[L - k] = -avgI[k];
    }
    this.gfft.inverse(gRe, gIm);

    // The peak between 1 ms and the longest delay, against the noise around it.
    const from = Math.max(1, Math.round(0.001 * this.decRate));
    let best = from;
    for (let t = from; t <= T; t++) if (gRe[t] > gRe[best]) best = t;
    let ss = 0;
    let cnt = 0;
    for (let t = from; t <= T; t++) {
      if (Math.abs(t - best) <= 3) continue;
      ss += gRe[t] * gRe[t];
      cnt++;
    }
    const noise = Math.sqrt(ss / Math.max(1, cnt)) + 1e-30;
    const conf = gRe[best] / noise;
    this.confidence = conf;
    if (conf < GCC_CLEAR) {
      this.pending = null;
      // Nothing comes back any more (headphones plugged in): stop taking anything out.
      if (++this.misses >= 4) this.found = false;
      return;
    }
    this.misses = 0;
    let tau = best;
    if (best > from && best < T) {
      const a = gRe[best - 1];
      const b = gRe[best];
      const c = gRe[best + 1];
      const den = a - 2 * b + c;
      if (den < 0) tau += Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
    }
    const d = Math.round(tau * this.dec);
    if (!this.found) {
      this.found = true;
      if (Math.abs(d - this.delay) > 2) this.setDelay(d);
      this.onDelay(d / this.sampleRate, conf);
      return;
    }
    if (Math.abs(d - this.delay) <= 2) {
      this.pending = null;
      return;
    }
    // A different delay must show twice running (a route change, a buffer that grew).
    if (this.pending !== null && Math.abs(d - this.pending) <= 2) {
      this.pending = null;
      this.setDelay(d);
      this.onDelay(d / this.sampleRate, conf);
    } else {
      this.pending = d;
    }
  }
}

/**
 * Lines up the cleaned microphone with the drum bus for the recorder. The
 * cleaning runs about a frame behind, so drum blocks wait until the
 * microphone under them is ready.
 */
export class RecFeed {
  private readonly ring = new Float32Array(1 << 17);
  private readonly mask = (1 << 17) - 1;
  private start = Infinity;
  private end = -Infinity;
  private queue: { frame: number; n: number; dl: Float32Array; dr: Float32Array }[] = [];

  constructor(private readonly send: (frame: number, n: number, data: Float32Array) => void) {}

  /** Cleaned microphone samples from context frame `frame` on. */
  clean(frame: number, data: Float32Array): void {
    if (!data.length) return;
    for (let i = 0; i < data.length; i++) this.ring[(frame + i) & this.mask] = data[i];
    if (frame < this.start || frame > this.end) this.start = frame;
    this.end = frame + data.length;
    this.flush(false);
  }

  /** The drum bus (left, right) for `n` frames from context frame `frame`, while recording. */
  drums(frame: number, n: number, dl: Float32Array, dr: Float32Array): void {
    this.queue.push({ frame, n, dl, dr });
    this.flush(false);
  }

  /** The recording ends: send the rest, silent where the microphone is not cleaned yet. */
  finish(): void {
    this.flush(true);
  }

  private flush(all: boolean): void {
    while (this.queue.length) {
      const b = this.queue[0];
      if (!all && b.frame + b.n > this.end) break;
      this.queue.shift();
      const out = new Float32Array(3 * b.n);
      const lo = Math.max(this.start, this.end - this.ring.length);
      for (let i = 0; i < b.n; i++) {
        const f = b.frame + i;
        out[i] = f >= lo && f < this.end ? this.ring[f & this.mask] : 0;
      }
      out.set(b.dl, b.n);
      out.set(b.dr, 2 * b.n);
      this.send(b.frame, b.n, out);
    }
  }
}
