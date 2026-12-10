/**
 * Trimming a finished recording without decoding it: an MP3 is cut between
 * its frames (about 26 ms each), a WAV between samples with a short fade at
 * each end. Nothing is encoded again, so it is instant and loses nothing.
 */

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

const KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

export interface Mp3Frames {
  /** Where each frame starts, in bytes. */
  starts: number[];
  /** Where the last frame ends. */
  end: number;
  samplesPerFrame: number;
  sampleRate: number;
}

/** The MPEG layer III frames of an MP3, after an ID3v2 tag if there is one. Null if there are none. */
export function mp3Frames(data: Uint8Array): Mp3Frames | null {
  const starts: number[] = [];
  let i = 0;
  let end = 0;
  let spf = 0;
  let rate = 0;
  if (data.length > 10 && data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) {
    i = 10 + (((data[6] & 0x7f) << 21) | ((data[7] & 0x7f) << 14) | ((data[8] & 0x7f) << 7) | (data[9] & 0x7f));
  }
  while (i + 4 <= data.length) {
    const b1 = data[i + 1];
    const b2 = data[i + 2];
    const ver = (b1 >> 3) & 3; // 3: MPEG-1, 2: MPEG-2, 0: MPEG-2.5
    const layer = (b1 >> 1) & 3; // 1: layer III
    const bi = b2 >> 4;
    const si = (b2 >> 2) & 3;
    if (data[i] !== 0xff || (b1 & 0xe0) !== 0xe0 || ver === 1 || layer !== 1 || bi === 0 || bi === 15 || si === 3) {
      // Junk before the first frame is skipped; after the frames, it ends them.
      if (starts.length) break;
      i++;
      continue;
    }
    const r = RATES[ver][si];
    const kbps = (ver === 3 ? KBPS_V1 : KBPS_V2)[bi];
    const len = Math.floor(((ver === 3 ? 144 : 72) * kbps * 1000) / r) + ((b2 >> 1) & 1);
    if (i + len > data.length || (starts.length && r !== rate)) break;
    starts.push(i);
    spf = ver === 3 ? 1152 : 576;
    rate = r;
    i += len;
    end = i;
  }
  return starts.length ? { starts, end, samplesPerFrame: spf, sampleRate: rate } : null;
}

/** The part of an MP3 from `from` to `to` seconds, to the nearest whole frames around it. */
export function trimMp3(data: Uint8Array, from: number, to: number): Uint8Array {
  const f = mp3Frames(data);
  if (!f) return data;
  const dur = f.samplesPerFrame / f.sampleRate;
  const n = f.starts.length;
  const a = clamp(Math.floor(from / dur + 1e-9), 0, n - 1);
  const b = clamp(Math.ceil(to / dur - 1e-9), a + 1, n);
  return data.slice(f.starts[a], b < n ? f.starts[b] : f.end);
}

/**
 * The part of a 16-bit PCM WAV from `from` to `to` seconds, faded in and out
 * over `fade` seconds so the cut makes no click. Any other WAV comes back whole.
 */
export function trimWav(data: Uint8Array, from: number, to: number, fade = 0.01): Uint8Array {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let p = 12;
  let fmt = -1;
  while (p + 8 <= data.length) {
    const id = String.fromCharCode(data[p], data[p + 1], data[p + 2], data[p + 3]);
    const len = v.getUint32(p + 4, true);
    if (id === 'fmt ') fmt = p + 8;
    else if (id === 'data' && fmt >= 0) {
      if (v.getUint16(fmt, true) !== 1 || v.getUint16(fmt + 14, true) !== 16) return data;
      const channels = v.getUint16(fmt + 2, true);
      const rate = v.getUint32(fmt + 4, true);
      const frameBytes = 2 * channels;
      const at = p + 8;
      const total = Math.floor(Math.min(len, data.length - at) / frameBytes);
      const a = clamp(Math.round(from * rate), 0, total);
      const b = clamp(Math.round(to * rate), a, total);
      const out = new Uint8Array(at + (b - a) * frameBytes);
      out.set(data.subarray(0, at));
      out.set(data.subarray(at + a * frameBytes, at + b * frameBytes), at);
      const o = new DataView(out.buffer);
      o.setUint32(4, out.length - 8, true);
      o.setUint32(p + 4, out.length - at, true);
      const n = b - a;
      const k = Math.min(Math.round(fade * rate), n >> 1);
      for (let i = 0; i < k; i++) {
        const g = i / k;
        for (let c = 0; c < channels; c++) {
          const head = at + (i * channels + c) * 2;
          const tail = at + ((n - 1 - i) * channels + c) * 2;
          o.setInt16(head, Math.round(o.getInt16(head, true) * g), true);
          o.setInt16(tail, Math.round(o.getInt16(tail, true) * g), true);
        }
      }
      return out;
    }
    p += 8 + len + (len & 1);
  }
  return data;
}

/** The loudest sample in each of `columns` equal slices of the audio, over all channels (0..1). */
export function peaks(channels: readonly Float32Array[], columns: number): Float32Array {
  const out = new Float32Array(columns);
  const n = channels[0]?.length ?? 0;
  if (!n) return out;
  for (let c = 0; c < columns; c++) {
    const a = Math.floor((c * n) / columns);
    const b = Math.max(a + 1, Math.floor(((c + 1) * n) / columns));
    let m = 0;
    for (const ch of channels) for (let i = a; i < b && i < n; i++) m = Math.max(m, Math.abs(ch[i]));
    out[c] = Math.min(1, m);
  }
  return out;
}
