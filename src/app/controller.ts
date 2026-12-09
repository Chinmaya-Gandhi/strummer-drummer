import type { AnalyzerEvent, LockResult } from '../dsp/analyzer';
import { Drummer } from '../music/groove';
import { STYLES } from '../music/styles';
import type { InstrumentId, Intensity, StyleId } from '../music/types';
import { AudioEngine } from '../audio/engine';
import { GrooveClock } from '../audio/clock';
import type { StepInfo } from '../audio/scheduler';
import type { RecFormat, RecordedTrack, RecTracks } from '../audio/mixdown';
import { EnergyFollower, PresenceMonitor, TempoFollower, entryAfterGo, fitGrid, median, type GoEntry, type GoReading } from './follow';
import { saveSettings, type Settings } from '../settings';

export type JamState = 'idle' | 'starting' | 'countdown' | 'listening' | 'playing' | 'saving' | 'review';

export interface JamInfo {
  bpm: number;
  style: StyleId;
  instrument: InstrumentId;
  intensity: Intensity;
  beatsPerBar: number;
  /** The style the analysis picked (null after a tapped start). */
  detected: StyleId | null;
}

export interface Recording {
  tracks: RecordedTrack[];
  full: boolean;
  at: Date;
  format: RecFormat;
  mode: RecTracks;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const MIN_BPM = 40;
const MAX_BPM = 240;
/** Seconds of count-in: a tick on "3", "2" and "1", then the beep to play on. */
const COUNT_IN = 3;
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

  onState: (s: JamState) => void = () => {};
  onLevel: (rms: number) => void = () => {};
  /** The count-in: 3, 2, 1, then 0 on the beep to play on. */
  onCount: (n: number) => void = () => {};
  onOnset: (strength: number) => void = () => {};
  onEstimate: (bpm: number) => void = () => {};
  onInfo: (info: JamInfo) => void = () => {};
  onMessage: (text: string) => void = () => {};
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

  get jamSeconds(): number {
    const ctx = this.engine.ctx;
    return ctx ? Math.max(0, ctx.currentTime - this.jamStart) : 0;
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
    if (this.state !== 'idle' && this.state !== 'review') return;
    const run = ++this.run;
    this.recording = null;
    this.setState('starting');
    await this.closing;
    try {
      await this.engine.open(this.settings.volume);
    } catch (err) {
      this.setState('idle');
      this.onError(err as Error);
      return;
    }
    const sched = this.engine.scheduler!;
    sched.onStep = (s) => this.onStep(s);
    sched.onBar = (bar) => this.onBar(bar);
    sched.onEnded = () => this.onDrumsEnded();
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
    this.go = null;
    this.entry = null;
    this.readings = [];
    void this.keepAwake(true);
    const ctx = this.engine.ctx!;
    const rec = { format: this.settings.format, tracks: this.settings.tracks, delaySec: this.rt };
    if (!this.settings.countIn) {
      this.jamStart = ctx.currentTime;
      this.engine.startRecording(rec);
      this.beginListening();
      return;
    }
    // Count in: a tick on "3", "2" and "1", then a beep an octave up to play on,
    // pitched above the guitar's tonal band (see entryAfterGo).
    const go = ctx.currentTime + 0.15 + COUNT_IN;
    for (let n = COUNT_IN; n > 0; n--) this.engine.beep(go - n, 1318.5, 0.2);
    this.engine.beep(go, 2637, 0.22, 0.045);
    this.countEnd = go;
    // Where that beep lands in what the microphone hears. Nothing before it is recorded.
    this.go = go + this.rt;
    this.jamStart = this.go - 0.1;
    this.engine.startRecording({ ...rec, fromTime: this.jamStart });
    this.setState('countdown');
    for (let n = COUNT_IN; n >= 0; n--) {
      await this.untilHeard(go - n);
      if (run !== this.run) return;
      this.onCount(n);
    }
    // The beep is no strum, and no "1": listen from just after it.
    this.beginListening(this.go + 0.1);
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
    if (this.state !== 'listening' && this.state !== 'playing') return;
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

  /** Drop the groove and find the beat again. */
  relisten(): void {
    if (this.state !== 'playing') return;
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
            this.firstOnset ??= e.onset.time;
            this.firstStrumThisRound ??= e.onset.time;
          } else if (this.state === 'playing') this.followOnset(e.onset.time, e.onset.rel);
          break;
        case 'estimate':
          if (this.state === 'listening') this.onEstimate(e.bpm);
          break;
        case 'lock':
          if (this.state === 'listening') this.enterPlay(e.lock, false);
          break;
        case 'presence':
          if (this.go !== null && this.entry === null) this.watchEntry(e);
          if (this.state === 'playing') this.presence?.push(e.time, e.tonal, e.rms);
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
    if (!this.settings.follow || !this.follower) return;
    let best: { time: number; period: number } | null = null;
    for (const b of this.beats) if (!best || Math.abs(b.time - t) < Math.abs(best.time - t)) best = b;
    if (best && Math.abs(best.time - t) < best.period) this.follower.add(t, best.time, best.period, rel);
  }

  private onBar(bar: number): void {
    const d = this.drummer;
    const c = this.clock;
    const ctx = this.engine.ctx;
    if (!d || !c || !ctx || bar < 0) return;
    if (bar === 0 && this.refinePending) this.refineEntry(c);

    if (this.settings.follow && this.follower && bar >= 1 && c.pendingPeriod === null) {
      const corr = this.follower.barEnd(c.period, c.bpb);
      if (corr) {
        c.nudge(corr.nudge);
        c.setPeriod(clamp(corr.period, 60 / MAX_BPM, 60 / MIN_BPM));
        if (Math.abs(60 / c.period - this.lastInfoBpm) >= 0.5) this.emitInfo();
      }
    }

    const level = this.presence?.takeBarLevel() ?? null;
    if (this.settings.energy === 'auto' && this.energy && level !== null) {
      const next = this.energy.bar(level);
      if (next) {
        d.configure({ intensity: next });
        this.emitInfo(next);
      }
    }

    if (this.settings.autoStop && this.presence) {
      const quiet = this.presence.quietFor(ctx.currentTime);
      const barSec = c.bpb * c.period;
      if (quiet > Math.max(2.5, 1.5 * barSec)) {
        if (!d.endingPending && !d.inEnding) d.requestEnding();
      } else if (quiet === 0 && d.endingPending) d.cancelEnding();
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
    if (!fit || Math.abs(fit.period / c.period - 1) > 0.02) return;
    c.nudge(clamp(fit.offset, -0.04, 0.04));
    c.setPeriod(clamp(fit.period, 60 / MAX_BPM, 60 / MIN_BPM));
    // Start following afresh from the corrected grid.
    this.follower = new TempoFollower(c.period);
    this.beats = [];
    if (Math.abs(60 / c.period - this.lastInfoBpm) >= 0.5) this.emitInfo();
  }

  private onDrumsEnded(): void {
    if (this.state !== 'playing') return;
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
    });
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
    const bpm = clamp(Math.round(60 / (c.pendingPeriod ?? c.period) + deltaBpm), MIN_BPM, MAX_BPM);
    c.setPeriod(60 / bpm);
    if (c.pendingPeriod !== null) c.setPeriodAtBar(60 / bpm);
    this.follower = new TempoFollower(60 / bpm);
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
    this.emitInfo();
  }

  /** Move "1" a beat later. */
  moveOne(): void {
    this.clock?.shiftOne();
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
      this.enterPlay(
        {
          bpm,
          period: p,
          // The first tap is "1".
          downbeatTime: a,
          beatsPerBar: STYLES[style].beatsPerBar,
          feel: { subdivision: 'eighth', swing: 0, offbeat: false, percussive: false, density: 2 },
          style,
          confidence: 1,
          elapsed: 0,
          forced: false,
          guitarRms: rms > 0.002 ? rms : 0,
          guitarTonal: tonal > 1e-5 ? tonal : 0,
          onsetCount: 0,
          barScores: { s3: 0, s4: 0 },
        },
        true,
      );
      this.taps = [];
      return `${Math.round(bpm)} BPM`;
    }
    this.clock?.align(a + (n - 1) * p, p);
    this.follower = new TempoFollower(p);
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
