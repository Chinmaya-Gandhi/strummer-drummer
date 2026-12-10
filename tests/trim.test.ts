import { describe, expect, it } from 'vitest';
import { WavWriter } from '../src/audio/mixdown';
import { mp3Frames, peaks, trimMp3, trimWav } from '../src/audio/trim';

/** MPEG-1 layer III at 128 kbps, 44.1 kHz, no padding: 417-byte frames of 1152 samples, numbered in byte 4. */
function fakeMp3(frames: number, tag = 0): Uint8Array {
  const out = new Uint8Array(tag + frames * 417);
  if (tag) out.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, tag - 10]);
  for (let f = 0; f < frames; f++) out.set([0xff, 0xfb, 0x90, 0x00, f], tag + f * 417);
  return out;
}

describe('Trimming an MP3', () => {
  it('finds its frames, after an ID3 tag', () => {
    const f = mp3Frames(fakeMp3(100, 30))!;
    expect(f.starts.length).toBe(100);
    expect(f.starts[0]).toBe(30);
    expect(f.end).toBe(30 + 100 * 417);
    expect(f.samplesPerFrame).toBe(1152);
    expect(f.sampleRate).toBe(44100);
  });

  it('keeps the whole frames around the part asked for', () => {
    const out = trimMp3(fakeMp3(100), 1, 2);
    // A frame is 26.1 ms: frames 38 (from 0.993 s) up to 76 (to 2.011 s).
    expect(out.length).toBe(39 * 417);
    expect(out[0]).toBe(0xff);
    expect(out[4]).toBe(38);
    expect(mp3Frames(out)!.starts.length).toBe(39);
  });

  it('keeps at least a frame, and leaves what is not an MP3 alone', () => {
    expect(trimMp3(fakeMp3(10), 5, 6).length).toBe(417);
    const junk = new Uint8Array([1, 2, 3, 4, 5]);
    expect(trimMp3(junk, 0, 1)).toBe(junk);
  });
});

describe('Trimming a WAV', () => {
  const wav = () => {
    const w = new WavWriter(2, 1000);
    const ch = new Float32Array(1000).fill(0.5);
    w.write([ch, ch], 1000);
    return w.finish();
  };

  it('cuts to the samples asked for and fixes the header', () => {
    const out = trimWav(wav(), 0.25, 0.75);
    expect(out.length).toBe(44 + 500 * 4);
    const v = new DataView(out.buffer);
    expect(v.getUint32(4, true)).toBe(out.length - 8);
    expect(v.getUint32(40, true)).toBe(500 * 4);
    // Faded in and out over 10 ms, untouched in between.
    expect(v.getInt16(44, true)).toBe(0);
    expect(v.getInt16(44 + 250 * 4, true)).toBeGreaterThan(16000);
    expect(Math.abs(v.getInt16(out.length - 2, true))).toBeLessThan(2000);
  });

  it('leaves a WAV it does not know alone', () => {
    const w = wav();
    new DataView(w.buffer).setUint16(34, 24, true); // 24-bit
    expect(trimWav(w, 0.1, 0.2)).toBe(w);
  });
});

describe('Waveform peaks', () => {
  it('takes the loudest sample of each slice, over the channels', () => {
    const p = peaks([new Float32Array([0, 0.5, -1, 0.25]), new Float32Array([0.6, 0, 0, 0])], 2);
    expect(Array.from(p).map((x) => Math.round(x * 100) / 100)).toEqual([0.6, 1]);
  });
});
