import { describe, expect, it } from 'vitest';
import { GrooveClock } from '../src/audio/clock';
import { TempoFollower, EnergyFollower, PresenceMonitor, fitGrid } from '../src/app/follow';
import { Limiter, RecorderCore, WavWriter, type RecorderOptions } from '../src/audio/mixdown';
import { Mp3Writer } from '../src/audio/mp3';

describe('GrooveClock', () => {
  const make = () => new GrooveClock({ period: 0.5, stepsPerBeat: 4, beatsPerBar: 4, bar: 0, step: 0, time: 10 });

  it('walks steps and bars on the grid', () => {
    const c = make();
    for (let i = 0; i < 16; i++) c.advance();
    expect(c.bar).toBe(1);
    expect(c.step).toBe(0);
    expect(c.time).toBeCloseTo(12, 9);
  });

  it('changes tempo for ½× / 2× only at the bar line', () => {
    const c = make();
    c.setPeriodAtBar(1);
    for (let i = 0; i < 16; i++) c.advance();
    expect(c.time).toBeCloseTo(12, 9);
    c.beginBar(4, 4);
    c.advance();
    expect(c.time).toBeCloseTo(12.25, 9);
  });

  it('moves "1" one beat later at the next beat', () => {
    const c = make();
    c.advance(); // step 1
    c.shiftOne();
    c.advance(); // step 2
    c.advance(); // step 3
    c.advance(); // beat 2 would start here, renumbered to beat 1
    expect(c.step).toBe(0);
    expect(c.bar).toBe(0);
    expect(c.time).toBeCloseTo(10.5, 9);
  });

  it('wraps a shift on "1" back to the last beat of the bar', () => {
    const c = make();
    for (let i = 0; i < 15; i++) c.advance();
    c.shiftOne();
    c.advance();
    expect(c.bar).toBe(0);
    expect(c.step).toBe(12);
  });

  it('aligns to tapped beats by the shortest way', () => {
    const c = make();
    c.align(10.04, 0.48);
    expect(c.period).toBe(0.48);
    expect(c.time).toBeCloseTo(10.04, 9);
    const d = make();
    d.advance(); // mid-beat
    d.align(10.3, 0.5); // the nearest tapped beat to the next beat (10.5) is 10.3
    expect(d.nextBeatTime()).toBeCloseTo(10.3, 9);
  });
});

/**
 * Plays guitar 8ths whose beat length is `beatAt(k)` (k = beat number) against a
 * grid that starts in sync at 0.5 s per beat and follows. Returns the final grid
 * period and the worst bar-line error after `settle` bars.
 */
function simulate(beatAt: (k: number) => number, bars: number, jitter = 0, settle = 16) {
  const onsets: number[] = [];
  let t = 0;
  for (let k = 0; k < 4 * bars + 8; k++) {
    const p = beatAt(k);
    onsets.push(t, t + p / 2);
    t += p;
  }
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  const f = new TempoFollower(0.5);
  let period = 0.5;
  let barStart = 0;
  let worst = 0;
  for (let b = 0; b < bars; b++) {
    const barEnd = barStart + 4 * period;
    for (const o of onsets) if (o >= barStart - 0.05 && o < barEnd - 0.05) f.add(o + jitter * rand(), barStart, period, 1);
    const c = f.barEnd(period, 4);
    if (c) period = c.period;
    barStart = barEnd + (c?.nudge ?? 0);
    if (b >= settle) {
      const near = onsets.reduce((a, o) => (Math.abs(o - barStart) < Math.abs(a - barStart) ? o : a), -1);
      worst = Math.max(worst, Math.abs(near - barStart));
    }
  }
  return { period, worst };
}

describe('TempoFollower', () => {
  it('follows a player who is 1% slower than the lock', () => {
    const { period, worst } = simulate(() => 0.505, 60);
    expect(period).toBeGreaterThan(0.503);
    expect(period).toBeLessThan(0.507);
    expect(worst).toBeLessThan(0.007);
  });

  it('does not keep the drift of a slightly-off lock as an offset', () => {
    // Locked 0.4% off: the first bar's error has already grown for half a bar.
    for (const beat of [0.502, 0.498]) {
      const { period, worst } = simulate(() => beat, 30, 0, 8);
      expect(Math.abs(period - beat)).toBeLessThan(0.0003);
      expect(worst).toBeLessThan(0.003);
    }
  });

  it('follows a player who gradually speeds up 3%', () => {
    const { period, worst } = simulate((k) => 0.5 - 0.015 * Math.min(1, k / 120), 60, 0, 4);
    expect(period).toBeLessThan(0.49);
    expect(worst).toBeLessThan(0.035);
  });

  it('does not drift when the player sits behind the drums', () => {
    // The player follows the grid with a constant lag: their tempo is the grid's.
    const f = new TempoFollower(0.5);
    let period = 0.5;
    let barStart = 0;
    for (let b = 0; b < 40; b++) {
      for (let k = 0; k < 8; k++) f.add(barStart + (k * period) / 2 + 0.03, barStart, period, 1);
      const c = f.barEnd(period, 4);
      if (c) period = c.period;
      barStart += 4 * period + (c?.nudge ?? 0);
    }
    expect(Math.abs(period - 0.5)).toBeLessThan(0.0015);
  });

  it('stays put with sloppy timing', () => {
    const { period } = simulate(() => 0.5, 40, 0.012);
    expect(Math.abs(period - 0.5)).toBeLessThan(0.004);
  });
});

describe('fitGrid', () => {
  // Strums every 8th at the true tempo, landing on "1" at t0 + phase.
  const strums = (period: number, phase: number, eighths: number, jitter = 0, swing = 0.5) => {
    let seed = 11;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
    const out: number[] = [];
    for (let k = -eighths; k < 0; k++) {
      const beat = Math.floor(k / 2);
      const pos = k % 2 === 0 ? 0 : swing;
      out.push(10 + phase + (beat + pos) * period + jitter * rand());
    }
    return out;
  };

  it('finds the phase and tempo error of a slightly fast lock', () => {
    // As seen live: locked 0.27% short, with "1" 9 ms late by the entry.
    const fit = fitGrid(strums(0.53571, 0.009, 20, 0.003), 10, 0.53425)!;
    expect(fit).not.toBeNull();
    expect(Math.abs(fit.offset - 0.009)).toBeLessThan(0.002);
    expect(Math.abs(fit.period - 0.53571)).toBeLessThan(0.0008);
  });

  it('ignores stray strums', () => {
    const s = strums(0.5, -0.01, 16, 0.002);
    s.push(10 - 2.31, 10 - 1.07, 10 - 0.66);
    s.sort((a, b) => a - b);
    const fit = fitGrid(s, 10, 0.5)!;
    expect(fit.offset).toBeCloseTo(-0.01, 2);
    expect(Math.abs(fit.period - 0.5)).toBeLessThan(0.001);
  });

  it('counts only the beats when the 8ths swing', () => {
    const fit = fitGrid(strums(0.5, 0, 24, 0, 0.62), 10, 0.5, true)!;
    expect(Math.abs(fit.offset)).toBeLessThan(0.001);
    expect(Math.abs(fit.period - 0.5)).toBeLessThan(0.0005);
  });

  it('weighs a short, sloppy fit against the lock', () => {
    const s = strums(0.53571, 0, 20, 0.006);
    const free = fitGrid(s, 10, 0.53425)!;
    const blended = fitGrid(s, 10, 0.53425, false, 0.0025 * 0.53425)!;
    expect(free.period).toBeGreaterThan(0.53425);
    expect(blended.period).toBeGreaterThan(0.53425);
    expect(blended.period).toBeLessThan(free.period);
    expect(Math.abs(blended.offset)).toBeLessThan(0.006);
  });

  it('places "1" alone when there is too little for a tempo', () => {
    expect(fitGrid(strums(0.5, 0.008, 3), 10, 0.5)).toBeNull();
    const few = fitGrid(strums(0.5, 0.008, 6), 10, 0.5)!;
    expect(few.period).toBe(0.5);
    expect(few.offset).toBeCloseTo(0.008, 6);
    // Plenty of strums (doubled), but all within three beats.
    const packed = strums(0.5, -0.005, 7);
    const p = fitGrid([...packed, ...packed.map((t) => t + 0.004)].sort((a, b) => a - b), 10, 0.5)!;
    expect(p.period).toBe(0.5);
    expect(Math.abs(p.offset + 0.003)).toBeLessThan(0.0021);
  });
});

describe('PresenceMonitor and EnergyFollower', () => {
  it('notices the guitar stopping', () => {
    const p = new PresenceMonitor(1, 0.1);
    for (let t = 0; t < 2; t += 0.1) p.push(t, 1, 0.1);
    expect(p.quietFor(2)).toBe(0);
    for (let t = 2; t < 5; t += 0.1) p.push(t, 0.05, 0.01);
    expect(p.quietFor(5)).toBeGreaterThan(2.8);
    p.push(5.1, 0.9, 0.1);
    expect(p.quietFor(5.1)).toBe(0);
  });

  it('changes energy only after two bars agree', () => {
    const e = new EnergyFollower(2);
    const lvl = (r: number) => ({ rms: r, tonal: r });
    expect(e.bar(lvl(2))).toBeNull();
    expect(e.bar(lvl(2))).toBe(3);
    expect(e.bar(lvl(1))).toBeNull();
    expect(e.bar(lvl(1))).toBe(2);
    expect(e.bar(lvl(0.3))).toBeNull();
    expect(e.bar(lvl(0.4))).toBe(1);
  });

  it('needs loudness and tonal energy to agree', () => {
    const e = new EnergyFollower(2);
    // Drums leaking into the mic: louder, but no more tonal.
    for (let i = 0; i < 4; i++) expect(e.bar({ rms: 1.9, tonal: 1.0 })).toBeNull();
    // A sparse chord: less tonal energy, same loudness.
    for (let i = 0; i < 4; i++) expect(e.bar({ rms: 0.95, tonal: 0.4 })).toBeNull();
    expect(e.level).toBe(2);
  });
});

const opts = (o: Partial<RecorderOptions> = {}): RecorderOptions => ({
  sampleRate: 48000,
  tracks: 'stems',
  delayFrames: 0,
  drumGain: 1,
  maxFrames: 48000 * 60,
  ...o,
});

function readWav(bytes: Uint8Array) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ch = v.getUint16(22, true);
  const n = v.getUint32(40, true) / 2;
  const data = new Float32Array(n);
  for (let i = 0; i < n; i++) data[i] = v.getInt16(44 + i * 2, true) / 32768;
  return { channels: ch, rate: v.getUint32(24, true), data };
}

/** Pushes `seconds` of audio in 512-frame blocks with clicks at the given frames. */
function feed(core: RecorderCore, seconds: number, micClicks: number[], drumClicks: number[]) {
  const total = Math.round(seconds * 48000);
  for (let f = 0; f < total; f += 512) {
    const mic = new Float32Array(512);
    const dl = new Float32Array(512);
    const dr = new Float32Array(512);
    for (const c of micClicks) if (c >= f && c < f + 512) mic[c - f] = 0.5;
    for (const c of drumClicks)
      if (c >= f && c < f + 512) {
        dl[c - f] = 0.5;
        dr[c - f] = 0.5;
      }
    core.push(1000 + f, mic, dl, dr);
  }
}

const firstAbove = (x: Float32Array, step: number, offset: number, th = 0.1) => {
  for (let i = offset; i < x.length; i += step) if (Math.abs(x[i]) > th) return (i - offset) / step;
  return -1;
};

describe('RecorderCore', () => {
  const wav = (ch: 1 | 2, sr: number) => new WavWriter(ch, sr);

  it('delays the drums so they line up with the guitar', () => {
    const core = new RecorderCore(opts({ delayFrames: 2400 }), wav);
    // The guitar is heard at frame 12000; the drum that the player heard with
    // it was rendered 2400 frames earlier.
    feed(core, 1, [12000], [9600]);
    core.commit(1000, 1);
    const [g, d] = core.finish();
    const G = readWav(g.data);
    const D = readWav(d.data);
    expect(G.channels).toBe(1);
    expect(D.channels).toBe(2);
    // Blocks start at frame 1000 and so does the recording: both land at index 12000.
    expect(firstAbove(G.data, 1, 0)).toBe(12000);
    expect(firstAbove(D.data, 2, 0)).toBe(12000);
  });

  it('trims the start at commit and applies the guitar gain', () => {
    const core = new RecorderCore(opts({ tracks: 'mix' }), wav);
    feed(core, 1, [30000], []);
    core.commit(1000 + 24000, 1.5);
    const [mix] = core.finish();
    const M = readWav(mix.data);
    expect(M.channels).toBe(2);
    const i = firstAbove(M.data, 2, 0);
    expect(i).toBe(30000 - 24000);
    expect(M.data[i * 2]).toBeCloseTo(0.75, 2);
  });

  it('finds the start and level by itself if it never got a lock', () => {
    const core = new RecorderCore(opts({ tracks: 'mix' }), wav);
    feed(core, 2, [60000], []);
    const [mix] = core.finish();
    const M = readWav(mix.data);
    const i = firstAbove(M.data, 2, 0);
    expect(i).toBeGreaterThan(14000);
    expect(i).toBeLessThan(15000);
    // Peak normalised to -6 dBFS.
    expect(M.data[i * 2]).toBeCloseTo(0.5, 2);
  });

  it('keeps nothing from before the count-in ends', () => {
    // A beep at 0.5 s and a strum at 1 s (blocks start at frame 1000).
    const core = new RecorderCore(opts({ tracks: 'mix', fromFrame: 1000 + 36000 }), wav);
    feed(core, 2, [24000, 48000], []);
    // Asked to start too early: it still starts at fromFrame.
    core.commit(0, 1);
    const [mix] = core.finish();
    expect(firstAbove(readWav(mix.data).data, 2, 0)).toBe(48000 - 36000);
  });

  it('keeps nothing from before the count-in, even without a lock', () => {
    const core = new RecorderCore(opts({ tracks: 'mix', fromFrame: 1000 + 36000 }), wav);
    feed(core, 2, [24000, 48000], []);
    // Without a lock it starts 0.3 s before the first loud sound, but never before fromFrame.
    const M = readWav(core.finish()[0].data);
    expect(firstAbove(M.data, 2, 0)).toBe(48000 - 36000);
  });

  it('returns nothing for silence', () => {
    const core = new RecorderCore(opts(), wav);
    feed(core, 1, [], []);
    expect(core.finish()).toEqual([]);
  });

  it('stops at the length limit', () => {
    const core = new RecorderCore(opts({ maxFrames: 48000 }), wav);
    core.commit(0, 1);
    feed(core, 2, [], []);
    expect(core.full).toBe(true);
    const [g] = core.finish();
    expect(g.duration).toBeCloseTo(1, 2);
  });

  describe('pause', () => {
    /** About `seconds` of a steady 0.4 on the microphone, from context frame 1000. Returns the frames pushed. */
    const steady = (core: RecorderCore, seconds: number) => {
      let f = 0;
      for (; f < seconds * 48000; f += 512) {
        core.push(1000 + f, new Float32Array(512).fill(0.4), new Float32Array(512), new Float32Array(512));
      }
      return f;
    };

    it('leaves the paused stretch out and fades across the join', () => {
      const core = new RecorderCore(opts(), wav);
      core.commit(1000, 1);
      core.pause(1000 + 48000);
      core.resume(1000 + 96000);
      const pushed = steady(core, 3);
      const G = readWav(core.finish()[0].data).data;
      // Three seconds in, one of them paused.
      expect(G.length).toBe(pushed - 48000);
      expect(G[47000]).toBeCloseTo(0.4, 2);
      expect(G[49000]).toBeCloseTo(0.4, 2);
      // Faded to silence at the join, both sides of it.
      expect(Math.abs(G[47999])).toBeLessThan(0.01);
      expect(Math.abs(G[48000])).toBeLessThan(0.01);
      expect(G[47999 - 288]).toBeGreaterThan(0.15);
      expect(G[47999 - 288]).toBeLessThan(0.25);
    });

    it('pauses before the recording is kept, too', () => {
      const core = new RecorderCore(opts({ tracks: 'mix' }), wav);
      core.pause(1000 + 48000);
      core.resume(1000 + 96000);
      const pushed = steady(core, 3);
      core.commit(1000, 1);
      expect(readWav(core.finish()[0].data).data.length).toBe(2 * (pushed - 48000));
    });

    it('stays paused when paused again before a resume comes', () => {
      const core = new RecorderCore(opts(), wav);
      core.commit(1000, 1);
      core.pause(1000 + 48000);
      // Counting back in, then paused again before the drums came back.
      core.resume(1000 + 96000);
      core.pause(1000 + 72000);
      steady(core, 3);
      expect(core.paused).toBe(true);
      expect(readWav(core.finish()[0].data).data.length).toBe(48000);
    });

    it('keeps the drums in line with the guitar across a pause', () => {
      const core = new RecorderCore(opts({ delayFrames: 2400 }), wav);
      core.commit(1000, 1);
      core.pause(1000 + 24000);
      core.resume(1000 + 48000);
      // Guitar at 60000, the drum heard with it rendered 2400 frames earlier.
      feed(core, 2, [60000], [57600]);
      const [g, d] = core.finish();
      const at = 60000 - 24000;
      expect(firstAbove(readWav(g.data).data, 1, 0)).toBe(at);
      expect(firstAbove(readWav(d.data).data, 2, 0)).toBe(at);
    });
  });

  it('limits peaks', () => {
    const lim = new Limiter(48000, 0.89);
    const x = new Float32Array(4800).map((_, i) => 1.6 * Math.sin(i / 7));
    lim.process([x], x.length);
    expect(Math.max(...x.map(Math.abs))).toBeLessThanOrEqual(0.8902);
  });
});

describe('Mp3Writer', () => {
  it('encodes stereo audio', () => {
    const w = new Mp3Writer(2, 48000, 192);
    const l = new Float32Array(48000).map((_, i) => 0.4 * Math.sin((2 * Math.PI * 440 * i) / 48000));
    w.write([l, l], l.length);
    const out = w.finish();
    expect(out.length).toBeGreaterThan(20000);
    // MPEG audio frame sync.
    expect(out[0]).toBe(0xff);
    expect(out[1] & 0xe0).toBe(0xe0);
  });

  it('halves 96 kHz input to 48 kHz', () => {
    const w = new Mp3Writer(1, 96000, 128);
    w.write([new Float32Array(96000)], 96000);
    expect(w.sampleRate).toBe(48000);
    expect(w.frames).toBe(48000);
    expect(w.finish().length).toBeGreaterThan(1000);
  });
});
