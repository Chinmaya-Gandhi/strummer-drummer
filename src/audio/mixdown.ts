/**
 * The recorder's signal path, kept free of browser APIs so it can be tested:
 * delays the drums so they line up with the guitar, waits to learn the guitar
 * level, mixes, limits and hands the audio to WAV or MP3 writers.
 */

export type RecFormat = 'mp3' | 'wav';
export type RecTracks = 'mix' | 'stems';
export type TrackId = 'mix' | 'guitar' | 'drums';

export interface TrackWriter {
  /** Planar float audio, `n` frames. */
  write(channels: Float32Array[], n: number): void;
  finish(): Uint8Array;
  readonly mime: string;
  readonly ext: string;
  /** Frames written, at `sampleRate`. */
  readonly frames: number;
  readonly sampleRate: number;
}

export interface RecordedTrack {
  id: TrackId;
  data: Uint8Array;
  mime: string;
  ext: string;
  duration: number;
  channels: number;
}

export interface RecorderOptions {
  sampleRate: number;
  tracks: RecTracks;
  /** How many frames later the drums are heard in the guitar's timeline. */
  delayFrames: number;
  /** Level of the drum bus in the recording. */
  drumGain: number;
  /** Stop recording after this many frames. */
  maxFrames: number;
  /** Keep nothing from before this context frame (a count-in). */
  fromFrame?: number;
}

export type WriterFactory = (channels: 1 | 2, sampleRate: number) => TrackWriter;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Instant-attack peak limiter: nothing passes above the threshold. */
export class Limiter {
  private g = 1;
  private readonly rel: number;

  constructor(
    sampleRate: number,
    private readonly threshold = 0.89,
    releaseSec = 0.12,
  ) {
    this.rel = 1 - Math.exp(-1 / (releaseSec * sampleRate));
  }

  process(ch: Float32Array[], n: number): void {
    const t = this.threshold;
    let g = this.g;
    for (let i = 0; i < n; i++) {
      let p = 0;
      for (const c of ch) p = Math.max(p, Math.abs(c[i]));
      if (p * g > t) g = t / p;
      else g += (1 - g) * this.rel;
      for (const c of ch) c[i] *= g;
    }
    this.g = g;
  }
}

/** 16-bit PCM WAV, built in memory. */
export class WavWriter implements TrackWriter {
  readonly mime = 'audio/wav';
  readonly ext = 'wav';
  frames = 0;
  private chunks: Int16Array[] = [];

  constructor(
    private readonly channels: 1 | 2,
    readonly sampleRate: number,
  ) {}

  write(ch: Float32Array[], n: number): void {
    const out = new Int16Array(n * this.channels);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < this.channels; c++) {
        const v = clamp(ch[c][i], -1, 1);
        out[i * this.channels + c] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
    }
    this.chunks.push(out);
    this.frames += n;
  }

  finish(): Uint8Array {
    const dataBytes = this.frames * this.channels * 2;
    const buf = new ArrayBuffer(44 + dataBytes);
    const v = new DataView(buf);
    const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    str(0, 'RIFF');
    v.setUint32(4, 36 + dataBytes, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, this.channels, true);
    v.setUint32(24, this.sampleRate, true);
    v.setUint32(28, this.sampleRate * this.channels * 2, true);
    v.setUint16(32, this.channels * 2, true);
    v.setUint16(34, 16, true);
    str(36, 'data');
    v.setUint32(40, dataBytes, true);
    const bytes = new Uint8Array(buf);
    let o = 44;
    for (const c of this.chunks) {
      bytes.set(new Uint8Array(c.buffer, c.byteOffset, c.byteLength), o);
      o += c.byteLength;
    }
    this.chunks = [];
    return bytes;
  }
}

/** Halves the sample rate (for MP3 at 88.2 / 96 kHz) with a short half-band filter. */
export class Decimator {
  private static readonly H = [-0.0322, 0, 0.2822, 0.5, 0.2822, 0, -0.0322];
  private readonly hist: Float32Array;
  private phase = 0;

  constructor() {
    this.hist = new Float32Array(Decimator.H.length);
  }

  /** Returns about n/2 output samples. */
  process(x: Float32Array, n: number): Float32Array {
    const H = Decimator.H;
    const L = H.length;
    const out = new Float32Array(Math.ceil(n / 2) + 1);
    let k = 0;
    for (let i = 0; i < n; i++) {
      this.hist.copyWithin(0, 1);
      this.hist[L - 1] = x[i];
      this.phase ^= 1;
      if (this.phase) {
        let s = 0;
        for (let j = 0; j < L; j++) s += H[j] * this.hist[j];
        out[k++] = s;
      }
    }
    return out.subarray(0, k);
  }
}

interface Pending {
  frame: number;
  mic: Float32Array;
  dl: Float32Array;
  dr: Float32Array;
}

interface Track {
  id: TrackId;
  writer: TrackWriter;
  limiter: Limiter;
  channels: 1 | 2;
  /** The last processed block, kept back so the very end can be faded out. */
  held: Float32Array[] | null;
}

const FADE_IN_SEC = 0.02;
/** Fade out into a pause and in after it, so the join doesn't click. */
const GAP_FADE_SEC = 0.012;
const PENDING_MAX_SEC = 30;

export class RecorderCore {
  private readonly o: RecorderOptions;
  private delay: number;
  private readonly ring: Float32Array[];
  private readonly mask: number;
  private w = 0;
  private pending: Pending[] = [];
  private committed = false;
  private guitarGain = 1;
  private written = 0;
  private fadeLeft = 0;
  private readonly tracks: Track[] = [];
  /** Stretches left out of the recording (pauses), in context frames. */
  private gaps: { from: number; to: number }[] = [];
  /** True once the length limit was reached. */
  full = false;

  constructor(opts: RecorderOptions, makeWriter: WriterFactory) {
    this.o = { ...opts };
    this.delay = Math.max(0, Math.round(opts.delayFrames));
    let size = 1;
    while (size < opts.sampleRate * 2) size <<= 1;
    this.ring = [new Float32Array(size), new Float32Array(size)];
    this.mask = size - 1;
    const add = (id: TrackId, channels: 1 | 2) =>
      this.tracks.push({ id, channels, writer: makeWriter(channels, opts.sampleRate), limiter: new Limiter(opts.sampleRate), held: null });
    if (opts.tracks === 'mix') add('mix', 2);
    else {
      add('guitar', 1);
      add('drums', 2);
    }
  }

  get isCommitted(): boolean {
    return this.committed;
  }

  /** Frames of audio written so far. */
  get length(): number {
    return this.written;
  }

  setDelay(frames: number): void {
    this.delay = clamp(Math.round(frames), 0, this.mask - 8192);
  }

  /** Leaves out what comes in from context frame `frame` on, until resume(). */
  pause(frame: number): void {
    const last = this.gaps[this.gaps.length - 1];
    if (last && last.to === Infinity) return;
    this.gaps.push({ from: Math.round(frame), to: Infinity });
  }

  /** Records again from context frame `frame` on. */
  resume(frame: number): void {
    const last = this.gaps[this.gaps.length - 1];
    if (!last || last.to !== Infinity) return;
    last.to = Math.max(last.from, Math.round(frame));
  }

  get paused(): boolean {
    return this.gaps.length > 0 && this.gaps[this.gaps.length - 1].to === Infinity;
  }

  /**
   * Applies the pauses to a block that starts at context frame `frame`: fades
   * its audio at their edges, and returns the parts of it to keep.
   */
  private cut(frame: number, chans: Float32Array[], n: number): [number, number][] {
    let parts: [number, number][] = [[0, n]];
    const F = Math.max(1, Math.round(GAP_FADE_SEC * this.o.sampleRate));
    for (const g of this.gaps) {
      const a = g.from - frame;
      const b = g.to - frame;
      if (b + F <= 0 || a - F >= n) continue;
      for (let i = Math.max(0, a - F); i < Math.min(n, a); i++) for (const c of chans) c[i] *= (a - i) / F;
      for (let i = Math.max(0, b); i < Math.min(n, b + F); i++) for (const c of chans) c[i] *= (i - b + 1) / F;
      parts = parts.flatMap(([s, e]): [number, number][] => {
        const lo = Math.max(s, a);
        const hi = Math.min(e, b);
        if (lo >= hi) return [[s, e]];
        const out: [number, number][] = [];
        if (s < lo) out.push([s, lo]);
        if (hi < e) out.push([hi, e]);
        return out;
      });
    }
    return parts;
  }

  /**
   * A block of audio: microphone and the drum bus, as they were at context frame `frame`.
   * The drums are delayed here to land where the player heard them.
   */
  push(frame: number, mic: Float32Array, dl: Float32Array, dr: Float32Array): void {
    const n = mic.length;
    const aL = new Float32Array(n);
    const aR = new Float32Array(n);
    const [rL, rR] = this.ring;
    const m = this.mask;
    for (let i = 0; i < n; i++) {
      rL[this.w & m] = dl[i];
      rR[this.w & m] = dr[i];
      const r = (this.w - this.delay) & m;
      aL[i] = rL[r];
      aR[i] = rR[r];
      this.w++;
    }
    const micCopy = mic.slice();
    // The drums' delay line keeps running through a pause; only what is kept changes.
    for (const [a, b] of this.cut(frame, [micCopy, aL, aR], n)) {
      this.take(frame + a, micCopy.subarray(a, b), aL.subarray(a, b), aR.subarray(a, b));
    }
  }

  private take(frame: number, mic: Float32Array, dl: Float32Array, dr: Float32Array): void {
    const n = mic.length;
    if (!this.committed) {
      const skip = Math.max(0, (this.o.fromFrame ?? -Infinity) - frame);
      if (skip >= n) return;
      this.pending.push({ frame: frame + skip, mic: mic.subarray(skip), dl: dl.subarray(skip), dr: dr.subarray(skip) });
      let total = this.pending.reduce((s, p) => s + p.mic.length, 0);
      while (total > PENDING_MAX_SEC * this.o.sampleRate && this.pending.length > 1) total -= this.pending.shift()!.mic.length;
      return;
    }
    this.process(mic, dl, dr);
  }

  /**
   * Start the recording proper at `startFrame` (just before the first strum),
   * now that the guitar level is known.
   */
  commit(startFrame: number, guitarGain: number): void {
    if (this.committed) {
      this.guitarGain = guitarGain;
      return;
    }
    this.committed = true;
    this.guitarGain = guitarGain;
    this.fadeLeft = Math.round(FADE_IN_SEC * this.o.sampleRate);
    for (const p of this.pending) {
      const end = p.frame + p.mic.length;
      if (end <= startFrame) continue;
      const from = Math.max(0, startFrame - p.frame);
      this.process(p.mic.subarray(from), p.dl.subarray(from), p.dr.subarray(from));
    }
    this.pending = [];
  }

  private process(mic: Float32Array, dl: Float32Array, dr: Float32Array): void {
    if (this.full) return;
    let n = mic.length;
    if (this.written + n >= this.o.maxFrames) {
      n = Math.max(0, this.o.maxFrames - this.written);
      this.full = true;
    }
    if (n === 0) return;
    const g = this.guitarGain;
    const dg = this.o.drumGain;
    // Fade in from silence at the very start.
    const fade = new Float32Array(n).fill(1);
    if (this.fadeLeft > 0) {
      const total = Math.round(FADE_IN_SEC * this.o.sampleRate);
      for (let i = 0; i < n && this.fadeLeft > 0; i++, this.fadeLeft--) fade[i] = 1 - this.fadeLeft / total;
    }
    for (const t of this.tracks) {
      let ch: Float32Array[];
      if (t.id === 'mix') {
        const L = new Float32Array(n);
        const R = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const gtr = mic[i] * g;
          L[i] = (gtr + dl[i] * dg) * fade[i];
          R[i] = (gtr + dr[i] * dg) * fade[i];
        }
        ch = [L, R];
      } else if (t.id === 'guitar') {
        const G = new Float32Array(n);
        for (let i = 0; i < n; i++) G[i] = mic[i] * g * fade[i];
        ch = [G];
      } else {
        const L = new Float32Array(n);
        const R = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          L[i] = dl[i] * dg * fade[i];
          R[i] = dr[i] * dg * fade[i];
        }
        ch = [L, R];
      }
      t.limiter.process(ch, n);
      if (t.held) t.writer.write(t.held, t.held[0].length);
      t.held = ch;
    }
    this.written += n;
  }

  /** Ends the recording. Returns nothing if there was nothing worth keeping. */
  finish(): RecordedTrack[] {
    if (!this.committed) {
      const all = this.pending;
      let peak = 0;
      for (const p of all) for (const v of p.mic) peak = Math.max(peak, Math.abs(v));
      if (peak < 0.003) return [];
      let start = all[0]?.frame ?? 0;
      outer: for (const p of all) {
        for (let i = 0; i < p.mic.length; i++) {
          if (Math.abs(p.mic[i]) > 0.25 * peak) {
            start = p.frame + i - Math.round(0.3 * this.o.sampleRate);
            break outer;
          }
        }
      }
      this.commit(start, clamp(0.5 / peak, 0.5, 40));
    }
    const out: RecordedTrack[] = [];
    for (const t of this.tracks) {
      if (t.held) {
        const n = t.held[0].length;
        for (const c of t.held) for (let i = 0; i < n; i++) c[i] *= 1 - i / n;
        t.writer.write(t.held, n);
        t.held = null;
      }
      const data = t.writer.finish();
      out.push({
        id: t.id,
        data,
        mime: t.writer.mime,
        ext: t.writer.ext,
        duration: t.writer.frames / t.writer.sampleRate,
        channels: t.channels,
      });
    }
    return this.written > 0 ? out : [];
  }
}
