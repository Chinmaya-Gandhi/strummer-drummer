import type { Feel, StyleId } from '../music/types';
import { FeatureExtractor, OnsetPicker, type FeatureFrame, type Onset } from './features';
import { analyzeBars, estimateTempo, type TempoEstimate } from './tempo';
import { analyzeFeel, suggestStyle } from './feel';
import { LevelRiseDetector, NoteChangeDetector, type MelodicOnset } from './melodic';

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
  /** Most notes were found by pitch or level (voice, flute, whistle), not as strums. */
  melodic: boolean;
}

export type AnalyzerEvent =
  | { type: 'level'; time: number; rms: number; peak: number }
  | { type: 'onset'; onset: Onset }
  /** rms: the player, with the app's own sound taken out; heard: everything the microphone hears. */
  | { type: 'presence'; time: number; tonal: number; rms: number; band: number; heard: number }
  /** The speaker-to-microphone delay was measured (seconds), from the drums coming back. */
  | { type: 'echo'; time: number; delay: number; confidence: number }
  | { type: 'estimate'; time: number; bpm: number; confidence: number; elapsed: number; onsets: number }
  | { type: 'lock'; lock: LockResult };

const WINDOW_SEC = 10;
/** Two onsets closer than this are one note. */
const SAME_NOTE_SEC = 0.045;
const KEEP_SEC = 12;
/** Wait at most this long for a confident lock, then go with the best guess. */
export const MAX_LISTEN_SEC = 9.5;
/**
 * A tune's notes say less about the beat than strums do, and a sung line that
 * sits loosely on the beat can make a wrong tempo look plausible. So a tune
 * waits for a surer reading: in sweeps of the test hum, 18 of 224 starting
 * points locked 6-8% fast at 0.5, none at 0.75, and every lock still came
 * within 8 s.
 */
const MELODIC_CONFIDENCE = 0.75;

/**
 * The listening brain. Feed it microphone blocks; it reports levels, onsets,
 * guitar presence and, while listening, the tempo lock.
 */
export class Analyzer {
  readonly sampleRate: number;
  readonly fx: FeatureExtractor;
  readonly fps: number;
  mode: AnalyzerMode = 'idle';
  /** What the microphone hears before the app's own sound is taken out (set by the worker). */
  heardRms: number | null = null;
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
  /** Melodic note starts, added to the flux curve the tempo is found in. */
  private readonly mel: Float32Array;
  private readonly levelRise: LevelRiseDetector;
  private readonly noteChange: NoteChangeDetector;
  /** Melodic onsets wait a moment, so that a strum found at the same time wins. */
  private pendingMel: { on: MelodicOnset; due: number }[] = [];
  private melEnv = 0;
  private readonly melDecay: number;
  private readonly bumpSigma: number;
  /** Sounding pitch frames this listening round, and how many had one clear pitch. */
  private voiced = { n: 0, single: 0 };
  private pitchLoud = -Infinity;
  private count = 0;
  private now = 0;
  private onsets: Onset[] = [];
  private events: AnalyzerEvent[] = [];
  /** First note this round, melodic ones included. */
  private firstOnset = NaN;
  /** First strum or struck note this round (melodic ones left out). */
  private firstHard = NaN;
  private lastOnset = -Infinity;
  /** Melodic onsets not yet reported: they are only once the input is clearly a tune. */
  private melBacklog: Onset[] = [];
  /** Whether the drums are following a tune (decided when listening ends). */
  private melodicPlay = false;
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
    this.mel = new Float32Array(this.cap);
    this.levelRise = new LevelRiseDetector(this.fps);
    // Pitch comes every other frame.
    this.noteChange = new NoteChangeDetector(2 / this.fps);
    this.melDecay = Math.pow(0.5, 1 / (2.5 * this.fps));
    this.bumpSigma = Math.max(1, Math.round(0.011 * this.fps));
    this.fx.onFrame = (f) => this.onFrame(f);
  }

  /** `from`: ignore onsets before this time (in context seconds). */
  setMode(mode: AnalyzerMode, from = -Infinity): void {
    if (mode === 'play' && this.mode === 'listen') this.melodicPlay = this.isMelodic();
    if (mode === 'listen') this.resetListen();
    this.mode = mode;
    this.heardFrom = from;
  }

  /** The player came in at `time`, on a beep that was not listened to. */
  startedAt(time: number): void {
    if (this.mode !== 'listen' || this.locked) return;
    if (Number.isNaN(this.firstOnset) || time < this.firstOnset) this.firstOnset = time;
    if (Number.isNaN(this.firstHard) || time < this.firstHard) this.firstHard = time;
    this.lastOnset = Math.max(this.lastOnset, time);
  }

  /** One clear pitch most of the time: a voice, flute or whistle rather than chords. */
  private isMelodic(): boolean {
    return this.voiced.n >= 20 && this.voiced.single >= 0.5 * this.voiced.n;
  }

  private melodicNow(): boolean {
    if (this.mode === 'listen') return this.isMelodic();
    return this.mode === 'play' && this.melodicPlay;
  }

  resetListen(): void {
    this.voiced = { n: 0, single: 0 };
    this.firstOnset = NaN;
    this.firstHard = NaN;
    this.melBacklog = [];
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
    this.mel[i] = 0;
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
          heard: this.heardRms ?? Math.sqrt(this.presenceRms / Math.max(1, this.presenceN)),
        });
      }
      this.lastPresence = f.time;
      this.presenceRms = 0;
      this.presenceBand = 0;
      this.presenceN = 0;
    }

    const on = this.picker.push(f);
    if (on && on.time >= this.heardFrom) {
      // A strum takes the place of a melodic onset found at the same time.
      this.onsets = this.onsets.filter((o) => !o.mel || Math.abs(o.time - on.time) >= SAME_NOTE_SEC);
      this.melBacklog = this.melBacklog.filter((o) => Math.abs(o.time - on.time) >= SAME_NOTE_SEC);
      this.addOnset(on);
    }
    this.melodic(f);
    this.flushMel();

    if (this.mode === 'listen' && !this.locked && f.time - this.lastEstimate >= 0.25) {
      this.lastEstimate = f.time;
      this.tryLock(f.time);
    }
  }

  private nearOnset(t: number): boolean {
    for (let k = this.onsets.length - 1; k >= 0; k--) {
      const d = this.onsets[k].time - t;
      if (Math.abs(d) < SAME_NOTE_SEC) return true;
      if (d < -1) break;
    }
    return false;
  }

  private addOnset(on: Onset): void {
    // Melodic onsets arrive late: keep the list in time order.
    let k = this.onsets.length;
    while (k > 0 && this.onsets[k - 1].time > on.time) k--;
    this.onsets.splice(k, 0, on);
    while (this.onsets.length && this.onsets[0].time < this.now - KEEP_SEC) this.onsets.shift();
    this.lastOnset = Math.max(this.lastOnset, on.time);
    if (this.mode === 'listen' && (Number.isNaN(this.firstOnset) || on.time < this.firstOnset)) this.firstOnset = on.time;
    if (on.mel) {
      if (this.mode !== 'idle') this.melBacklog.push(on);
      return;
    }
    if (this.mode === 'listen' && (Number.isNaN(this.firstHard) || on.time < this.firstHard)) this.firstHard = on.time;
    if (this.mode !== 'idle') this.events.push({ type: 'onset', onset: on });
  }

  /** Reports melodic onsets once the input is clearly a tune; drops stale ones until then. */
  private flushMel(): void {
    if (!this.melBacklog.length) return;
    if (this.melodicNow()) {
      for (const on of this.melBacklog) this.events.push({ type: 'onset', onset: on });
      this.melBacklog = [];
    } else {
      while (this.melBacklog.length && this.melBacklog[0].time < this.now - 8) this.melBacklog.shift();
    }
  }

  /** Voice, flute, whistle: notes found by a rise in level or a change of pitch. */
  private melodic(f: FeatureFrame): void {
    this.melEnv *= this.melDecay;
    if (this.mode === 'calibrate') return;
    const found: MelodicOnset[] = [];
    const lr = this.levelRise.push(f.time, f.level);
    if (lr) found.push(lr);
    if (f.pitch) {
      const p = f.pitch;
      const nc = this.noteChange.push(p);
      if (nc) found.push(nc);
      this.pitchLoud = Math.max(p.db, this.pitchLoud - 12 / this.fps);
      if (this.mode === 'listen' && p.time >= this.heardFrom && p.db > this.pitchLoud - 30 && p.db > -85) {
        this.voiced.n++;
        if (p.harm >= 0.55) this.voiced.single++;
      }
    }
    for (const m of found) if (m.time >= this.heardFrom) this.pendingMel.push({ on: m, due: f.time + 0.03 });
    while (this.pendingMel.length && this.pendingMel[0].due <= f.time) {
      const { on: m } = this.pendingMel.shift()!;
      if (this.nearOnset(m.time)) continue;
      this.melEnv = Math.max(this.melEnv, m.strength);
      // Its place in the ring buffer: a bump on the curve the tempo is found in.
      const back = Math.round((this.now - m.time) * this.fps);
      const at = this.count - 1 - back;
      // As wide as a singer's timing is loose (about ±20 ms), so that the
      // beat's period still lines notes up.
      const sig = this.bumpSigma;
      for (let d = -2 * sig; d <= 2 * sig; d++) {
        const k = at + d;
        if (k < Math.max(0, this.count - this.cap) || k >= this.count) continue;
        this.mel[k % this.cap] += m.strength * Math.exp(-0.5 * (d / sig) ** 2);
      }
      const low = at >= 0 && at >= this.count - this.cap ? this.low[at % this.cap] : 0;
      this.addOnset({ time: m.time, strength: m.strength, low, high: 0, rel: Math.min(1, m.strength / Math.max(1e-6, this.melEnv)), mel: true });
    }
  }

  /** Copies the frames between t0 and t1 out of the ring buffer. */
  private window(t0: number, t1: number, melodic: boolean) {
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
      flux[k] = melodic ? this.flux[i] + this.mel[i] : this.flux[i];
      low[k] = this.low[i];
      rms[k] = this.rms[i];
      tonal[k] = this.tonal[i];
      chroma.set(this.chroma.subarray(i * 12, i * 12 + 12), k * 12);
    }
    const startTime = n > 0 ? this.tArr[a % this.cap] : t0;
    return { flux, low, rms, tonal, chroma, startTime, n };
  }

  private tryLock(now: number): void {
    // Melodic onsets count only when the input is a tune: on a guitar they
    // would add noise to strums that are found well already.
    const melodic = this.isMelodic();
    const first = melodic ? this.firstOnset : this.firstHard;
    if (Number.isNaN(first)) return;
    // The player stopped before we locked: start over.
    if (now - this.lastOnset > 3) {
      this.resetListen();
      return;
    }
    const elapsed = now - first;
    const from = Math.max(first - 0.3, now - WINDOW_SEC);
    const ons = this.onsets.filter((o) => o.time >= from && o.time <= now && (melodic || !o.mel));
    if (ons.length < 5 || elapsed < 2.4) return;

    const w = this.window(from, now, melodic);
    const est = estimateTempo({ fps: this.fps, startTime: w.startTime, flux: w.flux, low: w.low, onsets: ons, melodic });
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
    const good = est.confidence >= (melodic ? MELODIC_CONFIDENCE : 0.5) && est.gridFit >= 0.5;
    const forced = elapsed >= MAX_LISTEN_SEC;
    if (!((stable && enoughTime && good) || forced)) return;

    const bars = analyzeBars({ fps: this.fps, startTime: w.startTime, flux: w.flux, low: w.low, chroma: w.chroma, beats: est.beats, firstOnset: first, melodic });
    const rmsAt = (t: number) => {
      const k = Math.round((t - w.startTime) * this.fps);
      return k >= 0 && k < w.n ? w.rms[k] : 0;
    };
    const lastBeat = est.beats[est.beats.length - 1];
    const feel = analyzeFeel({ onsets: ons, beatTime: lastBeat, period: est.period, rmsAt });
    const style = suggestStyle(feel, est.bpm, bars.beatsPerBar, melodic);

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
        melodic,
      },
    });
  }
}
