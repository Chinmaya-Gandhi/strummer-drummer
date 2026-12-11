import type { AnalyzerEvent, LockResult } from '../dsp/analyzer';
import { Drummer } from '../music/groove';
import { STYLES } from '../music/styles';
import type { InstrumentId, Intensity, StyleId } from '../music/types';
import { AudioEngine, MicError } from '../audio/engine';
import { GrooveClock } from '../audio/clock';
import type { StepInfo } from '../audio/scheduler';
import type { RecFormat, RecordedTrack, RecTracks } from '../audio/mixdown';
import { BeatLossDetector, EnergyFollower, PresenceMonitor, TempoFollower, entryAfterGo, fitGrid, median, type GoEntry, type GoReading } from './follow';
import { saveSettings, type Settings } from '../settings';
import { PracticeScore, type PracticeResult } from './practice';

export type JamState = 'idle' | 'starting' | 'countdown' | 'listening' | 'playing' | 'paused' | 'resuming' | 'saving' | 'review';

/** The red line: the drums are about to stop at `to` (speaker time), counting down from `from`. */
export interface StopLine {
  from: number;
  to: number;
  /** 'end': the End button's big finish. 'auto': the player went quiet. */
  kind: 'end' | 'auto';
}

export interface JamInfo {
  bpm: number;
  style: StyleId;
  instrument: InstrumentId;
  intensity: Intensity;
  beatsPerBar: number;
  /** The style the analysis picked (null after a tapped start). */
  detected: StyleId | null;
  /** Heading for, or in, a chorus. */
  chorus: boolean;
  /** A drum machine: a set tempo, nothing followed. */
  machine: boolean;
  /** Practice: a drum machine that times each strum against the beat. */
  practice: boolean;
}

export interface Recording {
  tracks: RecordedTrack[];
  full: boolean;
  at: Date;
  format: RecFormat;
  mode: RecTracks;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** With ?debug in the address: the lock, the first "1" and each tempo correction, in the console. */
const DEBUG = typeof location !== 'undefined' && /[?&]debug\b/.test(location.search);
const r3 = (x: number) => Math.round(x * 1000) / 1000;
function dbg(what: string, data: Record<string, unknown>): void {
  if (DEBUG) console.log(`[sd] ${what} ${JSON.stringify(data)}`);
}
const MIN_BPM = 40;
const MAX_BPM = 240;
/** Seconds of count-in: a tick on "3", "2" and "1", then the beep to play on. */
const COUNT_IN = 3;
/** After a big finish's last hit, let it ring this long before stopping. */
const RING_OUT = 2.2;
/** The red line shows once the player has been quiet this long (or a beat, if longer). */
const QUIET_SHOW = 0.6;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The jam: listening, locking on, playing along, following, stopping with the
 * player, and recording. The UI talks only to this.
 */
export class JamController {
  readonly engine = new AudioEngine();
  state: JamState = 'idle';
  recording: Recording | null = null;
  private drummer: Drummer | null = null;
  private clock: GrooveClock | null = null;
  private follower: TempoFollower | null = null;
  private presence: PresenceMonitor | null = null;
  private energy: EnergyFollower | null = null;
  private loss: BeatLossDetector | null = null;
  /** Onsets heard since the last bar line, while playing. */
  private barOnsets = 0;
  /** The microphone's latest loudness while playing, without the drums coming back, and with them (see micMeter). */
  private micRms = 0;
  private micHeard = 0;
  /** A drum machine: drums at a set tempo, with nothing listened for or followed. */
  machine = false;
  private detected: StyleId | null = null;
  private lockSwing = 0;
  private committed = false;
  private firstOnset: number | null = null;
  private jamStart = 0;
  private listenStart = 0;
  private beats: { time: number; period: number }[] = [];
  private steps: StepInfo[] = [];
  private taps: number[] = [];
  /** Strums of this listening round, kept until the drums' first "1". */
  private strums: { time: number; rel: number }[] = [];
  private refinePending = false;
  private presenceLog: { time: number; tonal: number; rms: number }[] = [];
  private unlisten: (() => void) | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  private lastInfoBpm = 0;
  /** Bumped on every start and cancel, so a stale count-in stops. */
  private run = 0;
  private closing: Promise<void> = Promise.resolve();
  /** The count-in's last beep: when it is played, and when the microphone hears it. */
  private countEnd = 0;
  private go: number | null = null;
  /** How the player came in after it, once known. */
  private entry: GoEntry | null = null;
  private readings: GoReading[] = [];
  /** A big finish under way: its last hit lands on the "1" of `hitBar`. */
  private finale: { bars: number; hitBar: number; from: number } | null = null;
  /** The big finish's last hit is ringing out. */
  private ringing = false;
  /** What was going on when paused. */
  private pausedFrom: 'listening' | 'playing' = 'playing';
  /** Recording time the pause began, and all paused time so far (seconds). */
  private pausedAt = 0;
  private pausedTotal = 0;
  /** Bumped on every pause and resume, so a stale resume count stops. */
  private resumeRun = 0;

  onState: (s: JamState) => void = () => {};
  /** The End buttons: which one is under way (null when none). */
  onFinale: (bars: number | null) => void = () => {};
  onLevel: (rms: number) => void = () => {};
  /** The count-in: 3, 2, 1, then 0 on the beep to play on. */
  onCount: (n: number) => void = () => {};
  onOnset: (strength: number) => void = () => {};
  onEstimate: (bpm: number) => void = () => {};
  onInfo: (info: JamInfo) => void = () => {};
  onMessage: (text: string) => void = () => {};
  /** Practice: each strum's offset from the beat (seconds; below zero is early). */
  onTiming: (offset: number) => void = () => {};
  private practice: PracticeScore | null = null;
  onError: (err: Error) => void = () => {};

  constructor(public settings: Settings) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && (this.state === 'listening' || this.state === 'playing')) void this.keepAwake(true);
    });
  }

  /** Round-trip delay in use, in seconds. */
  get rt(): number {
    return this.settings.latencyMs !== null ? this.settings.latencyMs / 1000 : this.engine.estimateLatency();
  }

  /** Seconds recorded so far (paused time left out). */
  get jamSeconds(): number {
    const ctx = this.engine.ctx;
    if (!ctx) return 0;
    const pausedNow = this.state === 'paused' || this.state === 'resuming' ? Math.max(0, ctx.currentTime - this.pausedAt) : 0;
    return Math.max(0, ctx.currentTime - this.jamStart - this.pausedTotal - pausedNow);
  }

  /** The tempo the drums play (or will play after a pause). */
  get bpm(): number | null {
    const c = this.clock;
    return c ? 60 / (c.pendingPeriod ?? c.period) : null;
  }

  /** The big finish's last hit is ringing out. */
  get ringingOut(): boolean {
    return this.ringing;
  }

  /** Which End button is under way. */
  get finaleBars(): number | null {
    return this.finale?.bars ?? null;
  }

  /** Seconds since the player's first strum in this listening round. */
  get listenSeconds(): number {
    const ctx = this.engine.ctx;
    if (!ctx || this.state !== 'listening') return 0;
    return Math.max(0, ctx.currentTime - Math.max(this.listenStart, this.firstStrumThisRound ?? Infinity));
  }
  private firstStrumThisRound: number | null = null;

  /** Seconds left in the count-in. */
  get countLeft(): number {
    return this.state === 'countdown' ? Math.max(0, this.countEnd - this.engine.heardTime()) : 0;
  }

  private setState(s: JamState): void {
    this.state = s;
    this.onState(s);
  }

  save(): void {
    saveSettings(this.settings);
  }

  // ---- Start and stop ----

  async start(): Promise<void> {
    const run = await this.open();
    if (run === null) return;
    const ctx = this.engine.ctx!;
    const rec = { format: this.settings.format, tracks: this.settings.tracks, delaySec: this.rt };
    if (!this.settings.countIn) {
      this.jamStart = ctx.currentTime;
      this.engine.startRecording(rec);
      this.beginListening();
      return;
    }
    const go = this.scheduleCountIn();
    this.jamStart = this.go! - 0.1;
    this.engine.startRecording({ ...rec, fromTime: this.jamStart });
    this.setState('countdown');
    if (!(await this.countDown(go, () => run === this.run))) return;
    // The beep is no strum, and no "1": listen from just after it.
    this.beginListening(this.go! + 0.1);
  }

  /** Opens the audio and the microphone for a new jam. Returns its run, or null if it could not start. */
  /** Opens the audio; with noMicOk, the drums play on their own when the microphone can't open. */
  private async open(noMicOk = false): Promise<number | null> {
    if (this.state !== 'idle' && this.state !== 'review') return null;
    const run = ++this.run;
    this.machine = false;
    this.practice = null;
    this.recording = null;
    this.setState('starting');
    await this.closing;
    try {
      await this.engine.open(this.settings.volume);
    } catch (err) {
      let alone = false;
      if (noMicOk && err instanceof MicError && err.kind !== 'insecure') {
        try {
          await this.engine.open(this.settings.volume, false);
          alone = true;
        } catch {
          /* report the microphone's error */
        }
      }
      if (!alone) {
        this.setState('idle');
        this.onError(err as Error);
        return null;
      }
      this.onMessage('No microphone, so the drums play on their own. Only they are recorded.');
    }
    const sched = this.engine.scheduler!;
    sched.onStep = (s) => this.onStep(s);
    sched.onBar = (bar, t) => this.onBar(bar, t);
    sched.onEnded = (t) => this.onDrumsEnded(t);
    this.engine.onRecordingFull = () => this.onMessage('Recording limit reached. The jam goes on, but the rest is not recorded.');
    this.engine.onMicLost = () => {
      this.onMessage('The microphone stopped.');
      void this.stop();
    };
    void this.engine.samplesReady.then(({ failed }) => {
      if (failed && (this.state === 'listening' || this.state === 'playing')) {
        this.onMessage('Some drum sounds did not load, so simple synth sounds stand in.');
      }
    });
    this.unlisten = this.engine.listen((evs) => this.onEvents(evs));
    this.committed = false;
    this.firstOnset = null;
    this.pausedTotal = 0;
    this.go = null;
    this.entry = null;
    this.readings = [];
    void this.keepAwake(true);
    return run;
  }

  /**
   * A drum machine: the drums start right away at `bpm` in the chosen style,
   * after count-in beeps at that tempo when the count-in is on (the drums'
   * pickup fill takes the last beat). Nothing is listened for or followed;
   * Listen again turns it into a jam that follows the player.
   */
  /** The drum machine at `bpm`; with practice, it also times each strum against the beat. */
  async startMachine(bpm: number, practice = false): Promise<void> {
    const run = await this.open(true);
    if (run === null) return;
    const ctx = this.engine.ctx!;
    this.machine = true;
    this.practice = practice ? new PracticeScore() : null;
    this.jamStart = ctx.currentTime;
    this.engine.startRecording({ format: this.settings.format, tracks: this.settings.tracks, delaySec: this.rt });
    this.setFinale(null);
    this.ringing = false;
    this.listenStart = ctx.currentTime;
    this.firstStrumThisRound = null;
    this.taps = [];
    this.strums = [];
    this.presenceLog = [];
    const style = this.pickStyle();
    const period = 60 / clamp(Math.round(bpm), MIN_BPM, MAX_BPM);
    const bpb = STYLES[style].beatsPerBar;
    const first = ctx.currentTime + 0.3;
    const beeps = this.settings.countIn ? bpb - 1 : 0;
    for (let k = 0; k < beeps; k++) this.engine.beep(first + k * period, k === 0 ? 1318.5 : 987.8, k === 0 ? 0.22 : 0.17);
    // "1" comes after the beeps and the pickup's beat; the grid is where the microphone hears it.
    const one = first + (beeps + 1) * period;
    this.enterPlay(this.manualLock(style, period, one + this.rt, 0, 0), true);
  }

  /**
   * Count in: a tick on "3", "2" and "1", then a beep an octave up to play on,
   * pitched above the guitar's tonal band (see entryAfterGo). Returns when the
   * last beep plays (context time).
   */
  private scheduleCountIn(): number {
    const ctx = this.engine.ctx!;
    const go = ctx.currentTime + 0.15 + COUNT_IN;
    for (let n = COUNT_IN; n > 0; n--) this.engine.beep(go - n, 1318.5, 0.2);
    this.engine.beep(go, 2637, 0.22, 0.045);
    this.countEnd = go;
    // Where that beep lands in what the microphone hears. Nothing before it is recorded.
    this.go = go + this.rt;
    this.entry = null;
    this.readings = [];
    return go;
  }

  /** Shows 3, 2, 1 and 0 as the count-in is heard. False if it was called off. */
  private async countDown(go: number, still: () => boolean): Promise<boolean> {
    for (let n = COUNT_IN; n >= 0; n--) {
      await this.untilHeard(go - n);
      if (!still()) return false;
      this.onCount(n);
    }
    return true;
  }

  /** Resolves when sound scheduled for context time `t` comes out of the speaker. */
  private async untilHeard(t: number): Promise<void> {
    while (this.engine.isOpen) {
      const wait = t - this.engine.heardTime();
      if (wait <= 0.005) return;
      await sleep(Math.min(wait, 0.25) * 1000);
    }
  }

  /** Called off during the count-in, before anything was recorded. */
  private cancel(): void {
    this.run++;
    this.unlisten?.();
    this.unlisten = null;
    void this.keepAwake(false);
    const engine = this.engine;
    this.closing = engine
      .stopRecording()
      .catch(() => null)
      .then(() => engine.close());
    this.setState('idle');
  }

  /** `from`: strums before this time are not heard (the count-in's last beep). */
  private beginListening(from?: number): void {
    this.drummer = null;
    this.clock = null;
    this.setFinale(null);
    this.ringing = false;
    this.firstStrumThisRound = null;
    this.listenStart = this.engine.ctx?.currentTime ?? 0;
    this.taps = [];
    this.strums = [];
    this.refinePending = false;
    this.presenceLog = [];
    this.engine.setMode('listen', from);
    this.setState('listening');
  }

  async stop(): Promise<void> {
    if (this.state === 'countdown') {
      this.cancel();
      return;
    }
    if (this.state !== 'listening' && this.state !== 'playing' && this.state !== 'paused' && this.state !== 'resuming') return;
    this.resumeRun++;
    this.ringing = false;
    this.setFinale(null);
    this.setState('saving');
    this.engine.scheduler?.stop(0.2);
    this.engine.setMode('idle');
    let result: { tracks: RecordedTrack[]; full: boolean } = { tracks: [], full: false };
    try {
      result = await this.engine.stopRecording();
    } catch (err) {
      this.onError(err as Error);
    }
    this.unlisten?.();
    this.unlisten = null;
    await this.engine.close();
    void this.keepAwake(false);
    this.drummer = null;
    this.clock = null;
    this.recording = { tracks: result.tracks, full: result.full, at: new Date(), format: this.settings.format, mode: this.settings.tracks };
    this.setState('review');
  }

  /** Back to the start screen. */
  reset(): void {
    if (this.state === 'review') this.setState('idle');
  }

  /**
   * Pauses the drums and the recording. While counting back in, goes back to
   * paused. The tempo, style and settings stay as they are.
   */
  pause(): void {
    const ctx = this.engine.ctx;
    if (!ctx) return;
    if (this.state === 'resuming') {
      this.resumeRun++;
      this.engine.scheduler?.stop(0.05);
      // Leave out the count again (the resume asked for was still to come).
      this.engine.pauseRecording(ctx.currentTime);
      this.setState('paused');
      return;
    }
    if ((this.state !== 'playing' && this.state !== 'listening') || this.ringing) return;
    this.resumeRun++;
    this.pausedFrom = this.state === 'playing' && this.drummer && this.clock ? 'playing' : 'listening';
    this.engine.scheduler?.stop(0.12);
    this.setFinale(null);
    this.engine.setMode('idle');
    // A moment ahead, so that the recording can fade out into the pause.
    this.pausedAt = ctx.currentTime + 0.04;
    this.engine.pauseRecording(this.pausedAt);
    this.taps = [];
    this.setState('paused');
  }

  /**
   * Carries on after a pause: one bar of clicks at the drums' tempo, and the
   * drums and the recording come back in together on the "1" after it. Paused
   * while listening, it counts in 3, 2, 1 as at the start.
   */
  async resume(): Promise<void> {
    const ctx = this.engine.ctx;
    const sched = this.engine.scheduler;
    if (this.state !== 'paused' || !ctx || !sched) return;
    const run = ++this.resumeRun;
    const still = () => run === this.resumeRun && this.state === 'resuming';
    const d = this.drummer;
    const c = this.clock;
    if (this.pausedFrom === 'listening' || !d || !c) {
      const go = this.scheduleCountIn();
      // From the beep on if the recording is under way; the beep itself is left out then.
      const back = this.committed ? this.go! + 0.05 : this.go! - 0.1;
      this.engine.resumeRecording(back);
      this.setState('resuming');
      if (!(await this.countDown(go, still))) return;
      this.pausedTotal += Math.max(0, back - this.pausedAt);
      this.beginListening(this.go! + 0.1);
      return;
    }
    const rt = this.rt;
    const period = c.pendingPeriod ?? c.period;
    const bpb = d.beatsPerBar;
    const first = ctx.currentTime + 0.3;
    for (let k = 0; k < bpb; k++) this.engine.beep(first + k * period, k === 0 ? 1318.5 : 987.8, k === 0 ? 0.22 : 0.17);
    // The "1": when the drums play it, and when the player is heard on it.
    const one = first + bpb * period;
    d.restart();
    this.clock = new GrooveClock({ period, stepsPerBeat: d.stepsPerBeat, beatsPerBar: bpb, bar: 0, step: 0, time: one + rt });
    this.refinePending = false;
    // Beats from before the pause are on the old grid.
    this.beats = [];
    sched.rt = rt;
    sched.start(d, this.clock);
    const back = one + rt - 0.05;
    this.engine.resumeRecording(back);
    this.setState('resuming');
    for (let k = 0; k < bpb; k++) {
      await this.untilHeard(first + k * period);
      if (!still()) return;
      this.onCount(bpb - k);
    }
    await this.untilHeard(one);
    if (!still()) return;
    this.pausedTotal += Math.max(0, back - this.pausedAt);
    this.follower = new TempoFollower(period);
    this.loss?.reset();
    this.presence?.restart();
    this.engine.setMode('play');
    this.setState('playing');
    this.emitInfo();
  }

  /**
   * Ends the song in `bars` bars: the groove lifts, the last of them builds
   * up, one big hit lands on the "1" after, and then the jam stops and plays
   * back. Asked again for the same length, calls it off.
   */
  endIn(bars: number): void {
    const d = this.drummer;
    const c = this.clock;
    if (this.state !== 'playing' || !d || !c || this.ringing) return;
    if (this.finale) {
      // Too late once the last hit is on its way.
      if (!d.cancelFinale()) return;
      const same = this.finale.bars === bars;
      this.setFinale(null);
      if (same) {
        this.onMessage('Carrying on.');
        return;
      }
    }
    d.cancelEnding();
    // Counted from the next bar the drummer has not started yet.
    const next = Math.max(0, c.step === 0 ? c.bar : c.bar + 1);
    const hitBar = next + bars;
    d.endAt(hitBar);
    this.setFinale({ bars, hitBar, from: this.engine.heardTime() });
  }

  private setFinale(f: { bars: number; hitBar: number; from: number } | null): void {
    const was = this.finale?.bars ?? null;
    this.finale = f;
    if ((f?.bars ?? null) !== was) this.onFinale(f?.bars ?? null);
  }

  /** Grid time of bar `bar`'s "1", as the drums are now set to play. */
  private barLineTime(bar: number): number | null {
    const c = this.clock;
    if (!c) return null;
    const cur = c.time - c.step * c.stepDur;
    return cur + (bar - c.bar) * c.bpb * (c.pendingPeriod ?? c.period);
  }

  /** How long the player may be quiet before the drums end the song. */
  private quietLimit(c: GrooveClock): number {
    return Math.max(2.5, 1.5 * c.bpb * c.period);
  }

  /** The red line, while the drums are about to stop (speaker time). */
  stopLine(): StopLine | null {
    const c = this.clock;
    const d = this.drummer;
    const ctx = this.engine.ctx;
    if (this.state !== 'playing' || !c || !d || !ctx || this.ringing) return null;
    const rt = this.rt;
    if (this.finale) {
      const hit = this.barLineTime(this.finale.hitBar);
      return hit === null ? null : { from: this.finale.from, to: hit - rt, kind: 'end' };
    }
    if (!this.settings.autoStop || !this.presence) return null;
    const since = this.presence.since;
    if (since === null) return null;
    const show = since + Math.max(QUIET_SHOW, c.period);
    if (ctx.currentTime < show) return null;
    // The ending's hit lands on the first bar line once the quiet has lasted long enough.
    const due = since + this.quietLimit(c);
    const cur = this.barLineTime(c.bar)!;
    const barSec = c.bpb * c.period;
    const hit = cur + Math.max(0, Math.ceil((due - cur - 1e-6) / barSec)) * barSec;
    return { from: show - rt, to: hit - rt, kind: 'auto' };
  }

  /** Drop the groove and find the beat again. */
  relisten(): void {
    if (this.state !== 'playing') return;
    if (!this.engine.hasMic) {
      this.onMessage('Listening needs the microphone. Allow it, then tap Start.');
      return;
    }
    this.machine = false;
    this.engine.scheduler?.stop(0.15);
    this.beginListening();
  }

  // ---- Analysis ----

  private onEvents(events: AnalyzerEvent[]): void {
    for (const e of events) {
      switch (e.type) {
        case 'level':
          this.onLevel(e.rms);
          break;
        case 'onset':
          this.onOnset(e.onset.rel);
          if (this.state === 'listening' || this.refinePending) {
            this.strums.push({ time: e.onset.time, rel: e.onset.rel });
            while (this.strums.length && this.strums[0].time < e.onset.time - 8) this.strums.shift();
          }
          if (this.state === 'listening') {
            // Notes of a tune are reported once it is clear it is a tune, so
            // they can arrive after a later strum.
            this.firstOnset = Math.min(this.firstOnset ?? Infinity, e.onset.time);
            this.firstStrumThisRound = Math.min(this.firstStrumThisRound ?? Infinity, e.onset.time);
          } else if (this.state === 'playing') {
            this.barOnsets++;
            this.followOnset(e.onset.time, e.onset.rel);
            if (this.practice && this.machine) {
              const off = this.practice.onset(e.onset.time);
              if (off !== null) this.onTiming(off);
            }
          }
          break;
        case 'estimate':
          if (this.state === 'listening') this.onEstimate(e.bpm);
          break;
        case 'echo':
          dbg('echo', { delayMs: r3(e.delay * 1000), conf: Math.round(e.confidence), rtMs: r3(this.rt * 1000) });
          break;
        case 'lock':
          if (this.state === 'listening') this.enterPlay(e.lock, false);
          break;
        case 'presence':
          if (this.go !== null && this.entry === null) this.watchEntry(e);
          if (this.state === 'playing') {
            this.micRms = e.rms;
            this.micHeard = e.heard;
            this.presence?.push(e.time, e.tonal, e.rms);
          }
          else if (this.state === 'listening') {
            this.presenceLog.push({ time: e.time, tonal: e.tonal, rms: e.rms });
            if (this.presenceLog.length > 80) this.presenceLog.shift();
          }
          break;
      }
    }
  }

  private pickStyle(): StyleId {
    return this.settings.style === 'auto' ? (this.detected ?? 'pop') : this.settings.style;
  }

  private pickInstrument(style: StyleId): InstrumentId {
    return this.settings.instrument === 'auto' ? STYLES[style].instrument : this.settings.instrument;
  }

  private enterPlay(lock: LockResult, tapped: boolean): void {
    const ctx = this.engine.ctx;
    const sched = this.engine.scheduler;
    if (!ctx || !sched) return;
    const rt = this.rt;
    sched.rt = rt;
    this.engine.setRecordingDelay(rt);
    this.engine.echoHint(rt);
    if (!this.committed) {
      this.committed = true;
      const first = this.firstOnset ?? lock.downbeatTime - lock.elapsed;
      let start = Math.max(this.jamStart, first - 0.6);
      // After a count-in, leave its beep out unless the player came in with it.
      if (this.entry === 'after' && this.go !== null) start = Math.min(first - 0.05, Math.max(start, this.go + 0.2));
      // Bring the guitar to about -18 dBFS RMS (a tapped start may not have heard it yet).
      const gain = lock.guitarRms > 0.001 ? clamp(0.12 / lock.guitarRms, 0.5, 20) : 3;
      this.engine.commitRecording(start, gain);
    }
    if (!tapped) this.detected = lock.style;
    const style = this.pickStyle();
    const def = STYLES[style];
    this.lockSwing = lock.feel.swing >= 0.15 ? lock.feel.swing : 0;
    const intensity: Intensity = this.settings.energy === 'auto' ? 2 : this.settings.energy;
    const drummer = new Drummer({
      style,
      instrument: this.pickInstrument(style),
      intensity,
      percussion: this.settings.percussion,
      swing: this.lockSwing,
    });
    const period = lock.period;
    let down = lock.downbeatTime;
    // Reggae: if the chops sit on our beats, the real beat is half a beat away.
    if (def.offbeatGuitar && !lock.feel.offbeat && !tapped) down += period / 2;
    // Come in on the next "1" that still leaves time for a one-beat pickup.
    const barLen = def.beatsPerBar * period;
    const now = ctx.currentTime;
    const k = Math.ceil((now + 0.1 + rt + period - down) / barLen);
    const entry = down + Math.max(0, k) * barLen;
    dbg('lock', {
      bpm: r3(60 / period),
      conf: r3(lock.confidence),
      melodic: lock.melodic,
      style: lock.style,
      swing: r3(lock.feel.swing),
      elapsed: r3(lock.elapsed),
      down: r3(down),
      now: r3(now),
      rt: r3(rt),
      entry: r3(entry),
      strums: this.strums.length,
      tapped,
    });
    const spb = def.stepsPerBeat;
    this.clock = new GrooveClock({
      period,
      stepsPerBeat: spb,
      beatsPerBar: def.beatsPerBar,
      bar: -1,
      step: (def.beatsPerBar - 1) * spb,
      time: entry - period,
    });
    this.drummer = drummer;
    // Taps set the grid on purpose; a found lock is refined just before "1".
    this.refinePending = !tapped;
    this.follower = new TempoFollower(period);
    this.loss = new BeatLossDetector(lock.melodic);
    this.barOnsets = 0;
    // How the guitar sounded while we listened, measured the way the presence
    // monitor measures it while we play (so a steady player stays at medium).
    const level = this.listenLevel();
    const tonal = level?.tonal ?? lock.guitarTonal;
    this.presence = tonal > 1e-6 ? new PresenceMonitor(tonal, level?.rms ?? lock.guitarRms) : null;
    this.energy = new EnergyFollower(intensity);
    this.beats = [];
    this.steps = [];
    sched.start(drummer, this.clock);
    this.engine.setMode('play');
    this.setState('playing');
    this.emitInfo();
  }

  /** After a count-in: was the player's first strum on its last beep? (See entryAfterGo.) */
  private watchEntry(r: GoReading): void {
    const go = this.go!;
    if (r.time < go - 0.6) return;
    this.readings.push({ time: r.time, band: r.band, tonal: r.tonal });
    const entry = entryAfterGo(this.readings, go, this.firstOnset);
    if (!entry) return;
    this.entry = entry;
    this.readings = [];
    if (entry === 'on') {
      // That strum, though not heard as one, is where the song starts: likely its "1".
      this.firstOnset = go;
      this.engine.startedAt(go);
    }
  }

  /** Mean tonal energy and loudness of the guitar since its first strum this round. */
  private listenLevel(): { tonal: number; rms: number } | null {
    const from = this.firstStrumThisRound;
    if (from === null) return null;
    const log = this.presenceLog.filter((x) => x.time >= from);
    if (log.length < 5) return null;
    const mean = (f: (x: (typeof log)[number]) => number) => log.reduce((a, x) => a + f(x), 0) / log.length;
    return { tonal: mean((x) => x.tonal), rms: mean((x) => x.rms) };
  }

  private onStep(s: StepInfo): void {
    this.steps.push(s);
    if (this.steps.length > 400) this.steps.splice(0, this.steps.length - 400);
    if (s.step % s.stepsPerBeat === 0) {
      this.practice?.beat(s.gridTime, s.period, s.stepsPerBeat, s.bar);
      this.beats.push({ time: s.gridTime, period: s.period });
      if (this.beats.length > 24) this.beats.shift();
    }
  }

  /** Steps whose sound is reaching the speaker now (for the visuals). */
  takeHeardSteps(): StepInfo[] {
    const heard = this.engine.heardTime();
    let i = 0;
    while (i < this.steps.length && this.steps[i].time <= heard) i++;
    return this.steps.splice(0, i);
  }

  private followOnset(t: number, rel: number): void {
    if (!this.settings.follow || this.machine || !this.follower) return;
    let best: { time: number; period: number } | null = null;
    for (const b of this.beats) if (!best || Math.abs(b.time - t) < Math.abs(best.time - t)) best = b;
    if (best && Math.abs(best.time - t) < best.period) this.follower.add(t, best.time, best.period, rel);
  }

  private onBar(bar: number, gridTime: number): void {
    const d = this.drummer;
    const c = this.clock;
    const ctx = this.engine.ctx;
    if (!d || !c || !ctx || bar < 0) return;
    if (bar === 0 && this.refinePending) this.refineEntry(c);

    if (this.settings.follow && !this.machine && this.follower && bar >= 1 && c.pendingPeriod === null) {
      const f = this.follower;
      const corr = f.barEnd(c.period, c.bpb);
      if (corr) {
        dbg('follow', { bar, nudgeMs: r3(corr.nudge * 1000), bpm: r3(60 / corr.period) });
        c.nudge(corr.nudge);
        c.setPeriod(clamp(corr.period, 60 / MAX_BPM, 60 / MIN_BPM));
        if (Math.abs(60 / c.period - this.lastInfoBpm) >= 0.5) this.emitInfo();
      }
      // The player has clearly left the drums' tempo: find it again.
      const loss = this.loss;
      const playing = this.presence ? this.presence.since === null : this.barOnsets >= 4;
      const ending = d.finaleBar !== null || d.endingPending || d.inEnding;
      if (!ending && loss && loss.bar(f.status, f.pinned, playing, this.barOnsets)) {
        dbg('lost', { bar, status: f.status, pinned: f.pinned, onsets: this.barOnsets });
        loss.reset();
        // Not from inside the scheduler's own call.
        setTimeout(() => {
          if (this.state !== 'playing' || this.drummer !== d) return;
          this.onMessage('Your tempo changed a lot, so the drums are listening again.');
          this.relisten();
        }, 0);
      }
    }
    this.barOnsets = 0;

    const level = this.presence?.takeBarLevel() ?? null;
    if (this.settings.energy === 'auto' && this.energy && level !== null) {
      const next = this.energy.bar(level);
      if (next) {
        d.configure({ intensity: next });
        this.emitInfo(next);
      }
    }

    // The player went quiet: end on the first "1" after the red line runs out.
    // A big finish from the End buttons goes its own way.
    if (this.settings.autoStop && this.presence && d.finaleBar === null) {
      const since = this.presence.since;
      if (since !== null && gridTime >= since + this.quietLimit(c) - 1e-6) {
        if (!d.endingPending && !d.inEnding) d.requestEnding();
      } else if (since === null && d.endingPending) d.cancelEnding();
    }
  }

  /**
   * Just before the drums' first "1": lines the grid up with every strum heard
   * so far. None of them followed the drums yet, so any error they show is
   * the lock's own, and is corrected in full. (The follower would otherwise
   * take it for the player's habit and keep it.)
   */
  private refineEntry(c: GrooveClock): void {
    this.refinePending = false;
    const strums = this.strums.filter((s) => s.rel >= 0.2 && s.time > c.time - 6).map((s) => s.time);
    this.strums = [];
    // The lock's tempo is good to about 0.3%.
    const fit = fitGrid(strums, c.time, c.period, this.lockSwing > 0, 0.003 * c.period);
    dbg('refine', {
      t0: r3(c.time),
      strums: strums.length,
      bpm: r3(60 / c.period),
      offsetMs: fit ? r3(fit.offset * 1000) : null,
      toBpm: fit ? r3(60 / fit.period) : null,
    });
    if (!fit || Math.abs(fit.period / c.period - 1) > 0.02) return;
    c.nudge(clamp(fit.offset, -0.04, 0.04));
    c.setPeriod(clamp(fit.period, 60 / MAX_BPM, 60 / MIN_BPM));
    // Start following afresh from the corrected grid.
    this.follower = new TempoFollower(c.period);
    this.beats = [];
    if (Math.abs(60 / c.period - this.lastInfoBpm) >= 0.5) this.emitInfo();
  }

  private onDrumsEnded(lastTime: number): void {
    if (this.state !== 'playing') return;
    if (this.finale) {
      // The big finish: let the last hit ring, then stop and play it back.
      this.ringing = true;
      this.setFinale(null);
      const run = this.run;
      void this.untilHeard(lastTime + RING_OUT).then(() => {
        if (this.ringing && this.state === 'playing' && run === this.run) void this.stop();
      });
      return;
    }
    this.onMessage('Song over. Start playing again and the drummer will join in.');
    this.beginListening();
  }

  private emitInfo(intensity?: Intensity): void {
    const d = this.drummer;
    const c = this.clock;
    if (!d || !c) return;
    const cfg = d.config;
    const bpm = 60 / (c.pendingPeriod ?? c.period);
    this.lastInfoBpm = bpm;
    this.onInfo({
      bpm,
      style: cfg.style,
      instrument: cfg.instrument,
      intensity: intensity ?? cfg.intensity,
      beatsPerBar: STYLES[cfg.style].beatsPerBar,
      detected: this.detected,
      chorus: d.chorus,
      machine: this.machine,
      practice: this.machine && this.practice !== null,
    });
  }

  /** Practice mode's score of the last jam (null when it wasn't practice). */
  practiceResult(): PracticeResult | null {
    return this.practice?.result() ?? null;
  }

  // ---- Live controls ----

  /** Applies the style / instrument / energy / percussion settings to the drummer. */
  applySettings(): void {
    this.save();
    this.engine.setVolume(this.settings.volume);
    const d = this.drummer;
    if (!d) return;
    const style = this.pickStyle();
    const next: Parameters<Drummer['configure']>[0] = {
      style,
      instrument: this.pickInstrument(style),
      percussion: this.settings.percussion,
      swing: this.lockSwing,
    };
    if (this.settings.energy !== 'auto') next.intensity = this.settings.energy;
    else if (this.energy) this.energy = new EnergyFollower(d.config.intensity);
    d.configure(next);
    this.emitInfo();
  }

  setLatency(ms: number | null): void {
    this.settings.latencyMs = ms;
    this.save();
    const sched = this.engine.scheduler;
    if (sched && this.state === 'playing') {
      sched.rt = this.rt;
      this.engine.setRecordingDelay(this.rt);
    }
  }

  /** +/- a few BPM, right away. */
  nudgeTempo(deltaBpm: number): void {
    const c = this.clock;
    if (!c) return;
    this.setTempo(Math.round(60 / (c.pendingPeriod ?? c.period) + deltaBpm));
  }

  /** A new tempo, right away. */
  setTempo(bpm: number): void {
    const c = this.clock;
    if (!c) return;
    const b = clamp(Math.round(bpm), MIN_BPM, MAX_BPM);
    c.setPeriod(60 / b);
    if (c.pendingPeriod !== null) c.setPeriodAtBar(60 / b);
    this.follower = new TempoFollower(60 / b);
    this.loss?.reset();
    this.emitInfo();
  }

  /** Half or double time, from the next bar line. */
  scaleTempo(factor: 0.5 | 2): void {
    const c = this.clock;
    if (!c) return;
    const bpm = 60 / (c.pendingPeriod ?? c.period) * factor;
    if (bpm < MIN_BPM || bpm > MAX_BPM) {
      this.onMessage(`That would be ${Math.round(bpm)} BPM, outside ${MIN_BPM}–${MAX_BPM}.`);
      return;
    }
    c.setPeriodAtBar(60 / bpm);
    this.follower = new TempoFollower(60 / bpm);
    this.loss?.reset();
    this.emitInfo();
  }

  /** Move "1" a beat later. */
  moveOne(): void {
    this.clock?.shiftOne();
  }

  /** Into a chorus or back to the verse (see Drummer.setChorus). */
  setChorus(on: boolean): void {
    const d = this.drummer;
    if (!d || (this.state !== 'playing' && this.state !== 'paused' && this.state !== 'resuming')) return;
    d.setChorus(on);
    this.emitInfo();
  }

  /** Where the song is heading: a chorus, or the verse. */
  get chorus(): boolean {
    return this.drummer?.chorus ?? false;
  }

  /**
   * While the drums play: the player's loudness (the drums coming back from
   * the speaker taken out), everything the microphone hears, and the loudness
   * under which the player counts as quiet.
   */
  micMeter(): { rms: number; heard: number; quietRms: number | null; quiet: boolean } {
    const p = this.presence;
    return { rms: this.micRms, heard: this.micHeard, quietRms: p ? p.quietRms : null, quiet: p ? p.since !== null : false };
  }

  /** A lock made by hand (taps, or the drum machine): `down` is a "1" where the microphone hears it. */
  private manualLock(style: StyleId, period: number, down: number, rms: number, tonal: number): LockResult {
    return {
      bpm: 60 / period,
      period,
      downbeatTime: down,
      beatsPerBar: STYLES[style].beatsPerBar,
      feel: { subdivision: 'eighth', swing: 0, offbeat: false, percussive: false, density: 2 },
      style,
      confidence: 1,
      elapsed: 0,
      forced: false,
      guitarRms: rms,
      guitarTonal: tonal,
      onsetCount: 0,
      barScores: { s3: 0, s4: 0 },
      melodic: false,
    };
  }

  /**
   * Tap along with the beat. While listening, four taps start the drums at the
   * tapped tempo (first tap = "1"); while playing, taps re-time the drums.
   */
  tap(): string | null {
    const ctx = this.engine.ctx;
    if (!ctx || (this.state !== 'listening' && this.state !== 'playing')) return null;
    // A tap is made with the guitar: place it where the microphone hears the guitar.
    const t = this.engine.heardTime() + this.rt;
    const last = this.taps[this.taps.length - 1];
    if (last !== undefined && (t - last > 2 || t - last < 0.2)) this.taps = [];
    this.taps.push(t);
    if (this.taps.length > 8) this.taps.shift();
    if (this.taps.length < 4) return `Tap ${4 - this.taps.length} more`;
    // Least-squares line through the taps: t_i = a + i * p.
    const n = this.taps.length;
    const mi = (n - 1) / 2;
    const mt = this.taps.reduce((s, x) => s + x, 0) / n;
    let num = 0;
    let den = 0;
    this.taps.forEach((x, i) => {
      num += (i - mi) * (x - mt);
      den += (i - mi) ** 2;
    });
    const p = num / den;
    const a = mt - p * mi;
    const bpm = 60 / p;
    if (!(bpm >= MIN_BPM && bpm <= MAX_BPM)) return 'Taps too far apart';
    const resid = median(this.taps.map((x, i) => Math.abs(x - (a + i * p))));
    if (resid > 0.06) return 'Keep tapping steadily';
    if (this.state === 'listening') {
      const tonal = median(this.presenceLog.map((x) => x.tonal));
      const rms = median(this.presenceLog.map((x) => x.rms));
      const style = this.settings.style === 'auto' ? this.detected ?? 'pop' : this.settings.style;
      // The first tap is "1".
      this.enterPlay(this.manualLock(style, p, a, rms > 0.002 ? rms : 0, tonal > 1e-5 ? tonal : 0), true);
      this.taps = [];
      return `${Math.round(bpm)} BPM`;
    }
    this.clock?.align(a + (n - 1) * p, p);
    this.follower = new TempoFollower(p);
    this.loss?.reset();
    this.emitInfo();
    return `${Math.round(bpm)} BPM`;
  }

  /** Plays clicks and listens for them to measure the speaker-to-microphone delay. */
  async measureLatency(): Promise<number | null> {
    if (this.state !== 'idle' && this.state !== 'review') return null;
    const wasOpen = this.engine.isOpen;
    try {
      if (!wasOpen) await this.engine.open(this.settings.volume);
      const rt = await this.engine.measureLatency();
      if (rt !== null) this.setLatency(Math.round(rt * 1000));
      return rt;
    } finally {
      if (!wasOpen) await this.engine.close();
    }
  }

  private async keepAwake(on: boolean): Promise<void> {
    try {
      if (on) {
        if ('wakeLock' in navigator && !this.wakeLock) {
          this.wakeLock = await navigator.wakeLock.request('screen');
          this.wakeLock.addEventListener('release', () => (this.wakeLock = null));
        }
      } else {
        await this.wakeLock?.release();
        this.wakeLock = null;
      }
    } catch {
      /* not allowed right now */
    }
  }
}
