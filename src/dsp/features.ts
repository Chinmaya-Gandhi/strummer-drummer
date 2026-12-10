import { RealFFT, hann } from './fft';
import { PitchTracker, type PitchFrame } from './melodic';

/** One analysis frame (about 5–6 ms apart). */
export interface FeatureFrame {
  /** Context time (s) of the frame, corrected for detection delay. */
  time: number;
  /** Full-band (40 Hz – 8 kHz) log spectral flux, mean per bin. */
  flux: number;
  /** Rise in low-frequency (< ~180 Hz) amplitude: bass strings, kick. */
  low: number;
  /** High-band (2–8 kHz) log spectral flux: pick attack, percussive strums. */
  high: number;
  /** RMS level of the frame's centre hop. */
  rms: number;
  /** Energy in sharp spectral peaks between 100 Hz and 2 kHz: sustained notes. */
  tonal: number;
  /** Level between 100 Hz and 2 kHz, where the guitar is (and no count-in "go" beep). */
  band: number;
  /** 12-bin pitch-class profile (shared buffer: copy it to keep it). */
  chroma: Float32Array;
  /** Level of 80 Hz – 4 kHz in dB, for notes that start by swelling (voice, flute). */
  level: number;
  /** Pitch from a longer frame, every other frame (shared object: copy it to keep it). */
  pitch?: PitchFrame;
}

const GAMMA = 1000; // log compression knee (~ -60 dBFS)
const LAG = 2; // SuperFlux frame lag
/**
 * Detection delay between the true start of a strum and the analysis frame
 * time, measured with synthetic strums in tests/onsets.test.ts.
 */
export const DETECTION_BIAS_SEC = 0.0;

/**
 * Streaming short-time analysis of mono audio. Push audio blocks with the
 * context frame number of their first sample; `onFrame` is called for each
 * new analysis frame.
 */
export class FeatureExtractor {
  readonly sampleRate: number;
  readonly frameSize: number;
  readonly hop: number;
  readonly fps: number;
  onFrame: (f: FeatureFrame) => void = () => {};
  /**
   * The app's own sound coming back from the speaker, predicted for the frame
   * starting at a context frame (see EchoCanceller.floorAt). What lies under
   * it is not heard as the player: it makes no onsets and no level.
   */
  echoFloor: ((start: number) => Float32Array | null) | null = null;

  private readonly ring: Float32Array;
  private readonly lowRing: Float32Array;
  private readonly mask: number;
  private written = 0;
  private nextStart = 0;
  private baseFrame = NaN;
  private readonly window: Float32Array;
  private readonly fft: RealFFT;
  private readonly frameBuf: Float32Array;
  private readonly logHist: Float32Array[];
  private readonly magHist: Float32Array[];
  private readonly masked: Float32Array;
  private readonly kLowHi: number;
  private histPos = 0;
  private framesDone = 0;
  private readonly maxRef: Float32Array;
  private readonly kLo: number;
  private readonly kHi: number;
  private readonly kHighLo: number;
  private readonly kTonLo: number;
  private readonly kTonHi: number;
  private readonly kChLo: number;
  private readonly kChHi: number;
  private readonly pcOfBin: Int8Array;
  private readonly kLev0: number;
  private readonly kLev1: number;
  private readonly pitch: PitchTracker;
  private readonly chroma = new Float32Array(12);
  private readonly lowHist: number[] = [0, 0];
  // Low-pass biquad state
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.frameSize = sampleRate > 50000 ? 2048 : sampleRate < 30000 ? 512 : 1024;
    this.hop = this.frameSize / 4;
    this.fps = sampleRate / this.hop;
    const ringSize = 1 << 15;
    this.ring = new Float32Array(ringSize);
    this.lowRing = new Float32Array(ringSize);
    this.mask = ringSize - 1;
    this.window = hann(this.frameSize);
    this.fft = new RealFFT(this.frameSize);
    this.frameBuf = new Float32Array(this.frameSize);
    const bins = this.frameSize / 2 + 1;
    this.logHist = Array.from({ length: LAG + 1 }, () => new Float32Array(bins));
    this.magHist = Array.from({ length: LAG + 1 }, () => new Float32Array(bins));
    this.masked = new Float32Array(bins);
    this.maxRef = new Float32Array(bins);
    const hz = (f: number) => Math.round((f * this.frameSize) / sampleRate);
    this.kLo = Math.max(1, hz(40));
    this.kHi = Math.min(bins - 2, hz(8000));
    this.kHighLo = hz(2000);
    this.kTonLo = Math.max(4, hz(100));
    this.kTonHi = Math.min(bins - 5, hz(2000));
    this.kChLo = Math.max(1, hz(130));
    this.kChHi = Math.min(bins - 1, hz(2100));
    this.kLev0 = Math.max(1, hz(80));
    this.kLev1 = Math.min(bins - 1, hz(4000));
    this.kLowHi = Math.max(1, hz(180));
    // Twice the frame: about 43 ms, enough to tell a low voice's notes apart.
    this.pitch = new PitchTracker(sampleRate, this.frameSize * 2);
    this.pcOfBin = new Int8Array(bins).fill(-1);
    for (let k = this.kChLo; k <= this.kChHi; k++) {
      const f = (k * sampleRate) / this.frameSize;
      this.pcOfBin[k] = (((Math.round(12 * Math.log2(f / 261.6256)) % 12) + 12) % 12) as number;
    }
    // RBJ low-pass, Butterworth Q, 180 Hz
    const w0 = (2 * Math.PI * 180) / sampleRate;
    const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
    const cw = Math.cos(w0);
    const a0 = 1 + alpha;
    this.b0 = (1 - cw) / 2 / a0;
    this.b1 = (1 - cw) / a0;
    this.b2 = (1 - cw) / 2 / a0;
    this.a1 = (-2 * cw) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  reset(): void {
    this.written = 0;
    this.nextStart = 0;
    this.baseFrame = NaN;
    this.framesDone = 0;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
    for (const h of this.logHist) h.fill(0);
    for (const h of this.magHist) h.fill(0);
  }

  push(x: Float32Array, startFrame: number): void {
    if (Number.isNaN(this.baseFrame)) this.baseFrame = startFrame - this.written;
    // If blocks were dropped, keep timestamps honest by re-basing.
    const expected = this.baseFrame + this.written;
    if (Math.abs(startFrame - expected) > 1) this.baseFrame = startFrame - this.written;
    const { ring, lowRing, mask, b0, b1, b2, a1, a2 } = this;
    for (let i = 0; i < x.length; i++) {
      const s = x[i];
      const y = b0 * s + b1 * this.x1 + b2 * this.x2 - a1 * this.y1 - a2 * this.y2;
      this.x2 = this.x1;
      this.x1 = s;
      this.y2 = this.y1;
      this.y1 = y;
      const p = (this.written + i) & mask;
      ring[p] = s;
      lowRing[p] = y * y;
    }
    this.written += x.length;
    while (this.written - this.nextStart >= this.frameSize) {
      this.computeFrame(this.nextStart);
      this.nextStart += this.hop;
    }
  }

  private computeFrame(start: number): void {
    const { ring, lowRing, mask, frameSize: N, hop: H, window, frameBuf } = this;
    for (let i = 0; i < N; i++) frameBuf[i] = ring[(start + i) & mask] * window[i];
    const mag = this.fft.forward(frameBuf);
    const scale = 4 / N;
    for (let k = 0; k < mag.length; k++) mag[k] *= scale;

    // Under the echo's level, both this frame and the one it is compared with
    // read as the echo: a drum hit coming back makes no flux, a strum above it does.
    const fl = this.echoFloor ? this.echoFloor(this.baseFrame + start) : null;
    this.magHist[this.histPos].set(mag);
    const cur = this.logHist[this.histPos];
    if (fl) for (let k = 0; k < mag.length; k++) cur[k] = Math.log1p(GAMMA * Math.max(mag[k], fl[k]));
    else for (let k = 0; k < mag.length; k++) cur[k] = Math.log1p(GAMMA * mag[k]);
    const ref = this.magHist[(this.histPos + 1) % (LAG + 1)]; // frame t - LAG
    const maxRef = this.maxRef;
    for (let k = 1; k < mag.length - 1; k++) {
      let m = Math.max(ref[k - 1], ref[k], ref[k + 1]);
      if (fl && fl[k] > m) m = fl[k];
      maxRef[k] = Math.log1p(GAMMA * m);
    }

    let flux = 0;
    let high = 0;
    if (this.framesDone >= LAG) {
      for (let k = this.kLo; k <= this.kHi; k++) {
        const d = cur[k] - maxRef[k];
        if (d > 0) {
          flux += d;
          if (k >= this.kHighLo) high += d;
        }
      }
      flux /= this.kHi - this.kLo + 1;
      high /= this.kHi - this.kHighLo + 1;
    }
    this.histPos = (this.histPos + 1) % (LAG + 1);

    // Centre hop: level and low-band energy
    const c0 = start + N / 2 - H / 2;
    let e = 0;
    let le = 0;
    for (let i = 0; i < H; i++) {
      const p = (c0 + i) & mask;
      e += ring[p] * ring[p];
      le += lowRing[p];
    }
    // Levels count only what stands above the echo.
    let src = mag;
    let keep = 1;
    let keepLow = 1;
    if (fl) {
      const mm = this.masked;
      let all = 0;
      let kept = 0;
      let allLow = 0;
      let keptLow = 0;
      for (let k = 0; k < mag.length; k++) {
        const p = mag[k] * mag[k];
        const q = Math.max(0, p - fl[k] * fl[k]);
        mm[k] = Math.sqrt(q);
        if (k >= this.kLo && k <= this.kHi) {
          all += p;
          kept += q;
        }
        if (k >= 1 && k <= this.kLowHi) {
          allLow += p;
          keptLow += q;
        }
      }
      src = mm;
      if (all > 0) keep = Math.sqrt(kept / all);
      if (allLow > 0) keepLow = Math.sqrt(keptLow / allLow);
    }
    const rmsV = Math.sqrt(e / H) * keep;
    const lowAmp = Math.sqrt(le / H) * keepLow;
    const lowPrev = this.lowHist[0];
    this.lowHist.shift();
    this.lowHist.push(lowAmp);
    const low = this.framesDone >= LAG ? Math.max(0, lowAmp - lowPrev) : 0;

    // Sustained tonal energy: sharp peaks only (noise and drum hits rarely qualify)
    let tonal = 0;
    let band = 0;
    for (let k = this.kTonLo; k <= this.kTonHi; k++) {
      const m = src[k];
      band += m * m;
      if (m > 0.0005 && m > src[k - 1] && m >= src[k + 1] && m > 4 * Math.max(src[k - 3], src[k + 3])) tonal += m;
    }
    band = Math.sqrt(band);

    const chroma = this.chroma;
    chroma.fill(0);
    let csum = 0;
    for (let k = this.kChLo; k <= this.kChHi; k++) {
      const v = src[k] * src[k];
      chroma[this.pcOfBin[k]] += v;
      csum += v;
    }
    if (csum > 1e-9) for (let i = 0; i < 12; i++) chroma[i] /= csum;

    let lev = 0;
    for (let k = this.kLev0; k <= this.kLev1; k++) lev += src[k] * src[k];
    const level = 10 * Math.log10(lev + 1e-12);

    // Pitch every other frame, from the 2N samples ending where this frame ends.
    let pitch: PitchFrame | undefined;
    if (this.framesDone % 2 === 0 && this.written >= start + N && start >= N) {
      pitch = this.pitch.analyze(ring, start - N, mask, (this.baseFrame + start) / this.sampleRate - DETECTION_BIAS_SEC);
    }

    this.framesDone++;
    const time = (this.baseFrame + start + N / 2) / this.sampleRate - DETECTION_BIAS_SEC;
    this.onFrame({ time, flux, low, high, rms: rmsV, tonal, band, chroma, level, pitch });
  }
}

export interface Onset {
  time: number;
  /** Flux at the peak. */
  strength: number;
  /** Low-band rise at the peak (bass strings on a downstroke). */
  low: number;
  /** High-band flux at the peak. */
  high: number;
  /** Strength relative to the recent loudest onset (0..1). */
  rel: number;
  /** Found by a change of pitch or a rise in level, not by a burst of new sound. */
  mel?: boolean;
}

/**
 * Online peak picking on the flux curve with an adaptive threshold.
 * Confirms an onset `post` frames after its peak (~17 ms).
 */
export class OnsetPicker {
  private readonly pre = 3;
  private readonly post = 3;
  private readonly avg: number;
  private readonly cap = 64;
  private readonly t = new Float64Array(64);
  private readonly f = new Float32Array(64);
  private readonly lo = new Float32Array(64);
  private readonly hi = new Float32Array(64);
  private readonly r = new Float32Array(64);
  private n = 0;
  private env = 0;
  private readonly envDecay: number;
  private lastOnset = -Infinity;
  private readonly minGap = 0.045;
  /** Absolute floor for flux at an onset (mean log units per bin). */
  minFlux = 0.06;
  /** Frames quieter than this RMS cannot hold an onset (~ -60 dBFS). */
  minRms = 0.001;

  constructor(fps: number) {
    this.avg = Math.round(0.11 * fps);
    this.envDecay = Math.pow(0.5, 1 / (2.5 * fps));
  }

  reset(): void {
    this.n = 0;
    this.env = 0;
    this.lastOnset = -Infinity;
  }

  push(fr: FeatureFrame): Onset | null {
    const i = this.n % this.cap;
    this.t[i] = fr.time;
    this.f[i] = fr.flux;
    this.lo[i] = fr.low;
    this.hi[i] = fr.high;
    this.r[i] = fr.rms;
    this.n++;
    this.env = Math.max(fr.flux, this.env * this.envDecay);
    const c = this.n - 1 - this.post;
    if (c < this.avg + 1) return null;
    const at = (j: number) => this.f[j % this.cap];
    const fc = at(c);
    const quiet = this.r[c % this.cap] < this.minRms && this.r[(c + 1) % this.cap] < this.minRms;
    if (fc < this.minFlux || quiet) return null;
    if (!(fc > at(c - 1))) return null;
    for (let j = c - this.pre; j <= c + this.post; j++) if (j !== c && at(j) > fc) return null;
    let mean = 0;
    for (let j = c - this.avg; j <= c + this.post; j++) mean += at(j);
    mean /= this.avg + this.post + 1;
    const delta = Math.max(0.04, 0.1 * this.env);
    if (fc < mean + delta) return null;
    const time = this.t[c % this.cap];
    if (time - this.lastOnset < this.minGap) return null;
    this.lastOnset = time;
    return {
      time,
      strength: fc,
      low: this.lo[c % this.cap],
      high: this.hi[c % this.cap],
      rel: this.env > 0 ? Math.min(1, fc / this.env) : 1,
    };
  }
}
