/**
 * Where the drummer is in the song: bar, step and the grid time of the
 * current step. Times are in the guitar's timeline (when the microphone hears
 * it); the scheduler converts them to play times.
 *
 * Tempo changes, phase nudges and moving "1" all happen here, so the
 * scheduler only ever asks "what is the next step, and when?".
 */
export interface ClockInit {
  period: number;
  stepsPerBeat: number;
  beatsPerBar: number;
  bar: number;
  step: number;
  /** Grid time of `step`. */
  time: number;
}

export class GrooveClock {
  bar: number;
  step: number;
  /** Grid time of the current step, in seconds. */
  time: number;
  /** Seconds per beat. */
  period: number;
  spb: number;
  bpb: number;
  private pendingBarPeriod: number | null = null;
  private pendingShift = 0;

  constructor(o: ClockInit) {
    this.period = o.period;
    this.spb = o.stepsPerBeat;
    this.bpb = o.beatsPerBar;
    this.bar = o.bar;
    this.step = o.step;
    this.time = o.time;
  }

  get stepDur(): number {
    return this.period / this.spb;
  }
  get stepsPerBar(): number {
    return this.spb * this.bpb;
  }
  get beat(): number {
    return Math.floor(this.step / this.spb);
  }
  get onBeat(): boolean {
    return this.step % this.spb === 0;
  }
  get bpm(): number {
    return 60 / this.period;
  }

  /**
   * Call at step 0 once the drummer has chosen the bar's grid: applies a
   * tempo change that was waiting for the bar line.
   */
  beginBar(stepsPerBeat: number, beatsPerBar: number): void {
    if (this.pendingBarPeriod !== null) {
      this.period = this.pendingBarPeriod;
      this.pendingBarPeriod = null;
    }
    this.spb = stepsPerBeat;
    this.bpb = beatsPerBar;
  }

  /** Moves to the next step. */
  advance(): void {
    this.time += this.stepDur;
    this.step++;
    if (this.step >= this.stepsPerBar) {
      this.step = 0;
      this.bar++;
    }
    if (this.pendingShift > 0 && this.step % this.spb === 0) {
      // This beat is renumbered one beat earlier in the bar, so "1" lands a beat later.
      this.pendingShift--;
      this.step -= this.spb;
      if (this.step < 0) {
        this.step += this.stepsPerBar;
        this.bar--;
      }
    }
  }

  /** New tempo from the next step on. */
  setPeriod(period: number): void {
    this.period = period;
  }

  /** New tempo from the next bar line (for ½× and 2×, so "1" stays put). */
  setPeriodAtBar(period: number): void {
    this.pendingBarPeriod = period;
  }

  get pendingPeriod(): number | null {
    return this.pendingBarPeriod;
  }

  /** Shift all future steps by `dt` seconds. */
  nudge(dt: number): void {
    this.time += dt;
  }

  /** Make "1" fall one beat later (applied at the next beat). */
  shiftOne(): void {
    this.pendingShift++;
  }

  /** Grid time of the next beat at or after the current step. */
  nextBeatTime(): number {
    const r = this.step % this.spb;
    return r === 0 ? this.time : this.time + (this.spb - r) * this.stepDur;
  }

  /**
   * Lines the beats up with a tapped grid: beats at `beatTime + k * period`.
   * Moves the next beat to the nearest tapped beat (never more than half a beat).
   */
  align(beatTime: number, period: number): void {
    this.period = period;
    this.pendingBarPeriod = null;
    const nb = this.nextBeatTime();
    const k = Math.round((nb - beatTime) / period);
    let shift = beatTime + k * period - nb;
    if (shift > period / 2) shift -= period;
    if (shift < -period / 2) shift += period;
    this.time += shift;
  }
}
