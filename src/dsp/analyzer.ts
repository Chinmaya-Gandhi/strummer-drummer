import type { Feel, StyleId } from '../music/types';
import { FeatureExtractor, OnsetPicker, type FeatureFrame, type Onset } from './features';
import { analyzeBars, estimateTempo, type TempoEstimate } from './tempo';
import { analyzeFeel, suggestStyle } from './feel';

export type AnalyzerMode = 'idle' | 'listen' | 'play' | 'calibrate';

export interface LockResult {
  bpm: number;
  /** Seconds per beat. */
  period: number;
  /** A bar line ("1") on the fitted grid, near the end of what was heard. */
  downbeatTime: number;
  beatsPerBar: 3 | 4;
  feel: Feel;
  style: StyleId;
  confidence: number;
  /** Seconds of playing before the lock. */
  elapsed: number;
  /** True when we gave up waiting for a confident estimate and went with the best guess. */
  forced: boolean;
  /** Typical guitar loudness while listening (linear RMS). */
  guitarRms: number;
  /** Typical sustained tonal energy while listening. */
  guitarTonal: number;
  /** Onsets used for the estimate (for debugging / tests). */
  onsetCount: number;
  /** Meter evidence: accent contrast for 3 and 4 beats per bar. */
  barScores: { s3: number; s4: number };
}

export type AnalyzerEvent =
  | { type: 'level'; time: number; rms: number; peak: number }
  | { type: 'onset'; onset: Onset }
  | { type: 'presence'; time: number; tonal: number; rms: number; band: number }
  | { type: 'estimate'; time: number; bpm: number; confidence: number; elapsed: number; onsets: number }
  | { type: 'lock'; lock: LockResult };

const WINDOW_SEC = 10;
const KEEP_SEC = 12;
/** Wait at most this long for a confident lock, then go with the best guess. */
export const MAX_LISTEN_SEC = 9.5;

/**
 * The listening brain. Feed it microphone blocks; it reports levels, onsets,
 * guitar presence and, while listening, the tempo lock.
 */
export class Analyzer {
  readonly sampleRate: number;
  readonly fx: FeatureExtractor;
  readonly fps: number;
  mode: AnalyzerMode = 'idle';
  /** Onsets before this time are not heard (a count-in's last beep). */
  private heardFrom = -Infinity;

  private readonly picker: OnsetPicker;
  private readonly cap: number;
  private readonly tArr: Float64Array;
  private readonly flux: Float32Array;
  private readonly low: Float32Array;
  private readonly rms: Float32Array;
  private readonly tonal: Float32Array;
  private readonly chroma: Float32Array;
  private count = 0;
  private now = 0;
  private onsets: Onset[] = [];
  private events: AnalyzerEvent[] = [];
  private firstOnset = NaN;
  private lastOnset = -Infinity;
  private lastEstimate = -Infinity;
  private history: TempoEstimate[] = [];
  private locked = false;
  private lastLevel = -Infinity;
  private levelRms = 0;
  private levelPeak = 0;
  private lastPresence = -Infinity;
  private readonly tonalRecent: number[] = [];
  private presenceRms = 0;
  private presenceN = 0;
  private presenceBand = 0;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.fx = new FeatureExtractor(sampleRate);
    this.fps = this.fx.fps;
    this.picker = new OnsetPicker(this.fps);
    this.cap = Math.ceil(KEEP_SEC * this.fps) + 16;
    this.tArr = new Float64Array(this.cap);
    this.flux = new Float32Array(this.cap);
    this.low = new Float32Array(this.cap);
    this.rms = new Float32Array(this.cap);
    this.tonal = new Float32Array(this.cap);
    this.chroma = new Float32Array(this.cap * 12);
    this.fx.onFrame = (f) => this.onFrame(f);
  }

  /** `from`: ignore onsets before this time (in context seconds). */
  setMode(mode: AnalyzerMode, from = -Infinity): void {
    if (mode === 'listen') this.resetListen();
    this.mode = mode;
    this.heardFrom = from;
  }

  /** The player came in at `time`, on a beep that was not listened to. */
  startedAt(time: number): void {
    if (this.mode !== 'listen' || this.locked) return;
    if (Number.isNaN(this.firstOnset) || time < this.firstOnset) this.firstOnset = time;
    this.lastOnset = Math.max(this.lastOnset, time);
  }

  resetListen(): void {
    this.firstOnset = NaN;
    this.history = [];
    this.locked = false;
    this.lastEstimate = -Infinity;
    this.onsets = this.onsets.filter((o) => o.time > this.now);
  }

  /** Process a block of mono samples whose first sample is at context frame `startFrame`. */
  process(block: Float32Array, startFrame: number): AnalyzerEvent[] {
    this.events = [];
    let pk = 0;
    for (let i = 0; i < block.length; i++) {
      const a = Math.abs(block[i]);
      if (a > pk) pk = a;
    }
    this.levelPeak = Math.max(this.levelPeak, pk);
    this.fx.push(block, startFrame);
    return this.events;
  }

  get currentTime(): number {
    return this.now;
  }

  private onFrame(f: FeatureFrame): void {
    const i = this.count % this.cap;
    this.tArr[i] = f.time;
    this.flux[i] = f.flux;
    this.low[i] = f.low;
    this.rms[i] = f.rms;
    this.tonal[i] = f.tonal;
    this.chroma.set(f.chroma, i * 12);
    this.count++;
    this.now = f.time;

    this.levelRms = Math.max(this.levelRms, f.rms);
    if (f.time - this.lastLevel >= 0.05) {
      this.events.push({ type: 'level', time: f.time, rms: this.levelRms, peak: this.levelPeak });
      this.lastLevel = f.time;
      this.levelRms = 0;
      this.levelPeak = 0;
    }

    // Guitar presence: tonal energy averaged over ~250 ms. Most frames of a
    // full chord have no clean peak and read 0, so any shorter or minimum-based
    // measure reads silence. (Drum hits have no clean peaks either.)
    this.tonalRecent.push(f.tonal);
    if (this.tonalRecent.length > Math.round(0.25 * this.fps)) this.tonalRecent.shift();
    this.presenceRms += f.rms * f.rms;
    this.presenceBand += f.band * f.band;
    this.presenceN++;
    if (f.time - this.lastPresence >= 0.1) {
      // Also before listening: a count-in compares the sound on its last beep with before it.
      if (this.mode !== 'calibrate') {
        this.events.push({
          type: 'presence',
          time: f.time,
          tonal: this.tonalRecent.reduce((a, b) => a + b, 0) / this.tonalRecent.length,
          rms: Math.sqrt(this.presenceRms / Math.max(1, this.presenceN)),
          band: Math.sqrt(this.presenceBand / Math.max(1, this.presenceN)),
        });
      }
      this.lastPresence = f.time;
      this.presenceRms = 0;
      this.presenceBand = 0;
      this.presenceN = 0;
    }

    const on = this.picker.push(f);
    if (on && on.time >= this.heardFrom) {
      this.onsets.push(on);
      while (this.onsets.length && this.onsets[0].time < f.time - KEEP_SEC) this.onsets.shift();
      this.lastOnset = on.time;
      if (this.mode !== 'idle') this.events.push({ type: 'onset', onset: on });
      if (this.mode === 'listen' && Number.isNaN(this.firstOnset)) this.firstOnset = on.time;
    }

    if (this.mode === 'listen' && !this.locked && f.time - this.lastEstimate >= 0.25) {
      this.lastEstimate = f.time;
      this.tryLock(f.time);
    }
  }

  /** Copies the frames between t0 and t1 out of the ring buffer. */
  private window(t0: number, t1: number) {
    const total = Math.min(this.count, this.cap);
    const first = this.count - total;
    let a = first;
    while (a < this.count && this.tArr[a % this.cap] < t0) a++;
    let b = this.count;
    while (b > a && this.tArr[(b - 1) % this.cap] > t1) b--;
    const n = b - a;
    const flux = new Float32Array(n);
    const low = new Float32Array(n);
    const rms = new Float32Array(n);
    const tonal = new Float32Array(n);
    const chroma = new Float32Array(n * 12);
    for (let k = 0; k < n; k++) {
      const i = (a + k) % this.cap;
      flux[k] = this.flux[i];
      low[k] = this.low[i];
      rms[k] = this.rms[i];
      tonal[k] = this.tonal[i];
      chroma.set(this.chroma.subarray(i * 12, i * 12 + 12), k * 12);
    }
    const startTime = n > 0 ? this.tArr[a % this.cap] : t0;
    return { flux, low, rms, tonal, chroma, startTime, n };
  }

  private tryLock(now: number): void {
    if (Number.isNaN(this.firstOnset)) return;
    // The player stopped before we locked: start over.
    if (now - this.lastOnset > 3) {
      this.resetListen();
      return;
    }
    const elapsed = now - this.firstOnset;
    const from = Math.max(this.firstOnset - 0.3, now - WINDOW_SEC);
    const ons = this.onsets.filter((o) => o.time >= from && o.time <= now);
    if (ons.length < 5 || elapsed < 2.4) return;

    const w = this.window(from, now);
    const est = estimateTempo({ fps: this.fps, startTime: w.startTime, flux: w.flux, low: w.low, onsets: ons });
    if (!est) return;
    this.events.push({ type: 'estimate', time: now, bpm: est.bpm, confidence: est.confidence, elapsed, onsets: ons.length });
    this.history.push(est);
    if (this.history.length > 4) this.history.shift();

    const h = this.history;
    const stable =
      h.length >= 3 &&
      h.slice(-3).every((e) => Math.abs(e.bpm / est.bpm - 1) < 0.025);
    // About a bar and a half, so there is something to find "1" in.
    const enoughTime = elapsed >= Math.max(3.0, 5.5 * est.period) && ons.length >= 6;
    const good = est.confidence >= 0.5 && est.gridFit >= 0.5;
    const forced = elapsed >= MAX_LISTEN_SEC;
    if (!((stable && enoughTime && good) || forced)) return;

    const bars = analyzeBars({ fps: this.fps, startTime: w.startTime, flux: w.flux, low: w.low, chroma: w.chroma, beats: est.beats, firstOnset: this.firstOnset });
    const rmsAt = (t: number) => {
      const k = Math.round((t - w.startTime) * this.fps);
      return k >= 0 && k < w.n ? w.rms[k] : 0;
    };
    const lastBeat = est.beats[est.beats.length - 1];
    const feel = analyzeFeel({ onsets: ons, beatTime: lastBeat, period: est.period, rmsAt });
    const style = suggestStyle(feel, est.bpm, bars.beatsPerBar);

    const sorted = (a: Float32Array) => Array.from(a).filter((v) => v > 0).sort((x, y) => x - y);
    const rmsSorted = sorted(w.rms);
    const pct = (a: number[], p: number) => (a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : 0);

    this.locked = true;
    this.events.push({
      type: 'lock',
      lock: {
        bpm: est.bpm,
        period: est.period,
        downbeatTime: est.beats[bars.downbeat],
        beatsPerBar: bars.beatsPerBar,
        feel,
        style,
        confidence: est.confidence,
        elapsed,
        forced: !(stable && enoughTime && good),
        guitarRms: pct(rmsSorted, 0.7),
        guitarTonal: w.n ? w.tonal.reduce((a, b) => a + b, 0) / w.n : 0,
        onsetCount: ons.length,
        barScores: { s3: +bars.score3.toFixed(2), s4: +bars.score4.toFixed(2) },
      },
    });
  }
}
