// Builds the app's drum & percussion one-shots.
//
// Usage:
//   node scripts/build-samples.mjs [--analyze] [--cache <dir>]
//
// Source: Versilian Community Sample Library (VCSL), CC0 1.0 (public domain)
//   https://github.com/sgossner/VCSL
// The kick drum is synthesized here (VCSL has orchestral bass drums only).
//
// Each hit is mixed to mono, trimmed to its attack, faded out, and normalised
// per voice so the natural difference between soft and hard layers is kept.
// Output: public/samples/*.wav and src/audio/sample-manifest.ts

import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readWav,
  writeWav16,
  toMono,
  peak,
  rms,
  db,
  centroid,
  attackIndex,
  highpass,
  mulberry32,
} from './lib/wav.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VCSL = 'https://raw.githubusercontent.com/sgossner/VCSL/master/';
const args = process.argv.slice(2);
const ANALYZE = args.includes('--analyze');
const cacheIdx = args.indexOf('--cache');
const CACHE = cacheIdx >= 0 ? path.resolve(args[cacheIdx + 1]) : path.join(ROOT, '.sample-cache', 'vcsl');
const OUT_DIR = path.join(ROOT, 'public', 'samples');
const MANIFEST = path.join(ROOT, 'src', 'audio', 'sample-manifest.ts');

const D = {
  cajon: 'Idiophones/Struck Idiophones/Cajon/',
  bongo: 'Membranophones/Struck Membranophones/Bongos/',
  clap: 'Idiophones/Struck Idiophones/Claps/',
  clave: 'Idiophones/Struck Idiophones/Claves/',
  cowbell: 'Idiophones/Struck Idiophones/Cowbells/',
  hat: 'Idiophones/Struck Idiophones/Hi-Hat Cymbal/',
  shaker: 'Idiophones/Struck Idiophones/Shaker, Small/',
  tamb1: 'Idiophones/Struck Idiophones/Tambourine 1/',
  tamb2: 'Idiophones/Struck Idiophones/Tambourine 2/',
  snare2: 'Membranophones/Struck Membranophones/Snare Drum, Modern 1/',
  snare3: 'Membranophones/Struck Membranophones/Snare Drum, Modern 2/',
  snare4: 'Membranophones/Struck Membranophones/Snare Drum, Modern 3/',
  tomH: 'Membranophones/Struck Membranophones/Tom 1/Stick/',
  tomL: 'Membranophones/Struck Membranophones/Tom 2/Stick/',
  cym1: 'Idiophones/Struck Idiophones/Suspended Cymbal 1/',
  cym2: 'Idiophones/Struck Idiophones/Suspended Cymbal 2/',
  conga: 'Membranophones/Struck Membranophones/Conga/',
};

/**
 * Voice definitions. Each layer lists source files (round robins) and the
 * highest velocity (0..1) it covers. `len` = max length in seconds,
 * `fade` = fade-out length, `hp` = high-pass corner in Hz.
 */
const VOICES = {
  kick: { synth: 'kick', len: 0.55, fade: 0.12, layers: [{ maxVel: 1, files: ['kick-a', 'kick-b'] }] },
  snare: {
    len: 0.55, fade: 0.2, hp: 60,
    layers: [
      { maxVel: 0.5, files: [D.snare3 + 'Snare3M_HitSN_v2_rr1_Mid.wav', D.snare3 + 'Snare3M_HitSN_v2_rr2_Mid.wav'] },
      { maxVel: 0.85, files: [D.snare3 + 'Snare3M_HitSN_v4_rr1_Mid.wav', D.snare3 + 'Snare3M_HitSN_v4_rr2_Mid.wav'] },
      { maxVel: 1, files: [D.snare3 + 'Snare3M_HitSN_v5_rr1_Mid.wav', D.snare3 + 'Snare3M_HitSN_v5_rr2_Mid.wav'] },
    ],
  },
  rim: {
    len: 0.3, fade: 0.1, hp: 80,
    layers: [{ maxVel: 1, files: [D.snare3 + 'Snare3M_Xstick_v2_rr1_Mid.wav', D.snare3 + 'Snare3M_Xstick_v2_rr2_Mid.wav'] }],
  },
  hatC: {
    len: 0.22, fade: 0.08, hp: 300,
    layers: [
      { maxVel: 0.45, files: [D.hat + 'HiHat_HitC_v1_rr1_Mid.wav', D.hat + 'HiHat_HitC_v1_rr2_Mid.wav'] },
      { maxVel: 0.75, files: [D.hat + 'HiHat_HitC_v2_rr1_Mid.wav', D.hat + 'HiHat_HitC_v2_rr2_Mid.wav'] },
      { maxVel: 1, files: [D.hat + 'HiHat_HitC_v4_rr1_Mid.wav', D.hat + 'HiHat_HitC_v4_rr2_Mid.wav'] },
    ],
  },
  hatO: { len: 1.1, fade: 0.5, hp: 300, layers: [{ maxVel: 1, files: [D.hat + 'HiHat_HitO_rr1_Mid.wav'] }] },
  ride: {
    len: 1.4, fade: 0.8, hp: 200,
    layers: [
      { maxVel: 0.6, files: [D.cym2 + 'susCymb2_hit_stick_pp1.wav'] },
      { maxVel: 1, files: [D.cym2 + 'susCymb2_hit_stick_mp1.wav'] },
    ],
  },
  crash: { len: 2.4, fade: 1.4, hp: 150, layers: [{ maxVel: 1, files: [D.cym1 + 'susCymb1_hit_stick_f1.wav'] }] },
  tomHi: { len: 0.7, fade: 0.3, hp: 50, layers: [{ maxVel: 1, files: [D.tomH + 'TomH_HitS_v3_rr1_Mid.wav'] }] },
  tomLo: { len: 0.85, fade: 0.35, hp: 40, layers: [{ maxVel: 1, files: [D.tomL + 'TomL_HitS_v3_rr1_Mid.wav'] }] },
  clap: {
    len: 0.4, fade: 0.15, hp: 150,
    layers: [{ maxVel: 1, files: [D.clap + 'Clap_rr1.wav', D.clap + 'Clap_rr2.wav', D.clap + 'Clap_rr3.wav'] }],
  },
  bongoHi: {
    len: 0.45, fade: 0.2, hp: 120,
    layers: [
      { maxVel: 0.55, files: [D.bongo + 'BongoH_Hit1_v1_rr1_Mid.wav', D.bongo + 'BongoH_Hit1_v1_rr2_Mid.wav'] },
      { maxVel: 0.85, files: [D.bongo + 'BongoH_Hit1_v2_rr1_Mid.wav', D.bongo + 'BongoH_Hit1_v2_rr2_Mid.wav'] },
      { maxVel: 1, files: [D.bongo + 'BongoH_Hit1_v3_rr1_Mid.wav', D.bongo + 'BongoH_Hit1_v3_rr2_Mid.wav'] },
    ],
  },
  bongoMute: {
    len: 0.3, fade: 0.12, hp: 120,
    layers: [
      { maxVel: 0.6, files: [D.bongo + 'BongoH_HitMuted1_v1_rr1_Mid.wav', D.bongo + 'BongoH_HitMuted1_v1_rr2_Mid.wav'] },
      { maxVel: 1, files: [D.bongo + 'BongoH_HitMuted1_v3_rr1_Mid.wav', D.bongo + 'BongoH_HitMuted1_v3_rr2_Mid.wav'] },
    ],
  },
  bongoLo: {
    len: 0.55, fade: 0.25, hp: 80,
    layers: [
      { maxVel: 0.55, files: [D.bongo + 'BongoL_Hit1_v1_rr1_Mid.wav', D.bongo + 'BongoL_Hit1_v1_rr2_Mid.wav'] },
      { maxVel: 0.85, files: [D.bongo + 'BongoL_Hit1_v2_rr1_Mid.wav', D.bongo + 'BongoL_Hit1_v2_rr2_Mid.wav'] },
      { maxVel: 1, files: [D.bongo + 'BongoL_Hit1_v3_rr1_Mid.wav', D.bongo + 'BongoL_Hit1_v3_rr2_Mid.wav'] },
    ],
  },
  // Cajón roles are assigned after analysis (bass = lowest centroid, slap = highest).
  cajonBass: { len: 0.6, fade: 0.25, hp: 35, layers: 'cajon:bass' },
  cajonSlap: { len: 0.45, fade: 0.2, hp: 60, layers: 'cajon:slap' },
  cajonTap: { len: 0.35, fade: 0.15, hp: 60, layers: 'cajon:tap' },
  congaHi: {
    len: 0.6, fade: 0.25, hp: 60,
    layers: [{ maxVel: 1, files: [D.conga + 'Conga_HitN_v2_rr1_Sum.wav', D.conga + 'Conga_HitN_v2_rr2_Sum.wav'] }],
  },
  congaLo: {
    len: 0.7, fade: 0.3, hp: 45,
    layers: [{ maxVel: 1, files: [D.conga + 'Tumba_HitN_v2_rr1_Sum.wav', D.conga + 'Tumba_HitN_v2_rr2_Sum.wav'] }],
  },
  shaker: {
    len: 0.2, fade: 0.08, hp: 400,
    layers: [
      { maxVel: 0.6, files: [D.shaker + 'Mid_ShakerHighFaster_Up_rr1.wav', D.shaker + 'Mid_ShakerHighFaster_Up_rr2.wav'] },
      { maxVel: 1, files: [D.shaker + 'Mid_ShakerHighFaster_Down_rr1.wav', D.shaker + 'Mid_ShakerHighFaster_Down_rr2.wav'] },
    ],
  },
  tambourine: {
    len: 0.6, fade: 0.3, hp: 300,
    layers: [
      { maxVel: 0.6, files: [D.tamb2 + 'Tamb2_Hit_v1_rr1_Mid.wav'] },
      { maxVel: 1, files: [D.tamb2 + 'Tamb2_Hit_v2_rr2_Mid.wav', D.tamb1 + 'Tamb1_Hit_v2_rr1_Mid.wav'] },
    ],
  },
  cowbell: { len: 0.5, fade: 0.25, hp: 200, layers: [{ maxVel: 1, files: [D.cowbell + 'Cowbell1_Normal_v3_rr1_Mid.wav'] }] },
  clave: { len: 0.3, fade: 0.12, hp: 300, layers: [{ maxVel: 1, files: [D.clave + 'Claves1_Hit_v2_rr1_Mid.wav'] }] },
};

const CAJON_FILES = [
  'Cajon_hit1_f_rr1.wav', 'Cajon_hit1_f_rr2.wav', 'Cajon_hit1_fff_rr1.wav', 'Cajon_hit1_mp_rr1.wav', 'Cajon_hit1_mp_rr2.wav',
  'Cajon_hit2_f_rr1.wav', 'Cajon_hit2_f_rr2.wav', 'Cajon_hit2_mp_rr1.wav', 'Cajon_hit2_pp_rr1.wav', 'Cajon_hit2_pp_rr2.wav',
  'Cajon_hit3_f_rr1.wav', 'Cajon_hit3_f_rr2.wav', 'Cajon_hit3_mp_rr1.wav', 'Cajon_hit3_p_rr1.wav', 'Cajon_hit3_p_rr2.wav',
].map((f) => D.cajon + f);

// Extra files we only look at in --analyze mode, to compare alternatives.
const ANALYZE_EXTRA = [
  D.snare2 + 'Snare2_HitSN_v7_rr1_Mid.wav',
  D.snare4 + 'Snare4_HitSN_v4_rr1_Mid.wav',
  D.cym2 + 'susCymb2_hit_stick_mf1.wav',
  D.tamb1 + 'Tamb1_Hit_v2_rr1_Mid.wav',
];

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function fetchCached(rel) {
  const local = path.join(CACHE, ...rel.split('/'));
  if (!(await exists(local))) {
    const url = VCSL + rel.split('/').map(encodeURIComponent).join('/');
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Download failed (${res.status}): ${rel}`);
    await mkdir(path.dirname(local), { recursive: true });
    await writeFile(local, Buffer.from(await res.arrayBuffer()));
  }
  return readFile(local);
}

async function load(rel) {
  const wav = readWav(await fetchCached(rel));
  return { ...wav, mono: toMono(wav.channels) };
}

function describe(rel, w) {
  const x = w.mono;
  const a = attackIndex(x, 0.03);
  const p = peak(x);
  let decay = x.length;
  const th = p * 0.01; // -40 dB
  for (let i = x.length - 1; i > a; i--) if (Math.abs(x[i]) > th) { decay = i; break; }
  return {
    file: rel.split('/').pop(),
    sr: w.sampleRate,
    ch: w.channels.length,
    bits: w.bits,
    dur: +(x.length / w.sampleRate).toFixed(2),
    peakDb: +db(p).toFixed(1),
    attackMs: +((a / w.sampleRate) * 1000).toFixed(1),
    rms80Db: +db(rms(x, a, Math.round(0.08 * w.sampleRate))).toFixed(1),
    centroid: Math.round(centroid(x, w.sampleRate, a)),
    decay40: +((decay - a) / w.sampleRate).toFixed(2),
  };
}

/** Synthesised acoustic-style kick: pitched body + soft thump + beater click. */
function synthKick(sr, variant) {
  const rand = mulberry32(variant === 'kick-a' ? 7 : 13);
  const n = Math.round(0.55 * sr);
  const out = new Float32Array(n);
  const base = variant === 'kick-a' ? 50 : 52;
  let phase = 0;
  let hp = 0;
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = base + 58 * Math.exp(-t / 0.035) + 45 * Math.exp(-t / 0.006);
    phase += (2 * Math.PI * f) / sr;
    const ampBody = Math.exp(-t / 0.2) * (1 - Math.exp(-t / 0.0007));
    const body = Math.sin(phase) * ampBody;
    const thump = Math.sin(phase * 2.3) * Math.exp(-t / 0.025) * 0.22;
    // Beater click: high-passed noise burst
    const noise = rand() * 2 - 1;
    hp = 0.86 * (hp + noise - prev);
    prev = noise;
    const click = hp * Math.exp(-t / 0.0025) * 0.35 + Math.sin(2 * Math.PI * 3100 * t) * Math.exp(-t / 0.003) * 0.06;
    const x = body + thump + click;
    out[i] = Math.tanh(1.7 * x) / Math.tanh(1.7);
  }
  return out;
}

function shape(x, sr, opts) {
  let y = opts.hp ? highpass(x, sr, opts.hp) : Float32Array.from(x);
  const a = attackIndex(y, 0.03);
  const pre = Math.round(0.0015 * sr);
  const start = Math.max(0, a - pre);
  const len = Math.min(y.length - start, Math.round(opts.len * sr));
  y = y.slice(start, start + len);
  const fadeIn = Math.min(pre, y.length);
  for (let i = 0; i < fadeIn; i++) y[i] *= i / fadeIn;
  const fade = Math.min(y.length, Math.round(opts.fade * sr));
  for (let i = 0; i < fade; i++) {
    const g = 0.5 + 0.5 * Math.cos((Math.PI * (i + 1)) / fade);
    y[y.length - fade + i] *= g;
  }
  // Drop the silent tail, if any
  let end = y.length;
  const th = peak(y) * 0.0015;
  while (end > 1 && Math.abs(y[end - 1]) < th) end--;
  return y.slice(0, end);
}

async function assignCajon() {
  const items = [];
  for (const rel of CAJON_FILES) {
    const w = await load(rel);
    items.push({ rel, w, info: describe(rel, w) });
  }
  // Group by hit type (hit1/hit2/hit3) and decide roles by spectral centroid.
  const groups = {};
  for (const it of items) {
    const g = it.info.file.match(/hit(\d)/)[1];
    (groups[g] ||= []).push(it);
  }
  const avg = (arr, k) => arr.reduce((s, it) => s + it.info[k], 0) / arr.length;
  const ranked = Object.entries(groups).sort((a, b) => avg(a[1], 'centroid') - avg(b[1], 'centroid'));
  return { items, ranked, avg };
}

async function analyze() {
  const seen = new Set();
  const rows = [];
  for (const [voice, def] of Object.entries(VOICES)) {
    if (def.synth || typeof def.layers === 'string') continue;
    for (const layer of def.layers) for (const rel of layer.files) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      rows.push({ voice, ...describe(rel, await load(rel)) });
    }
  }
  for (const rel of ANALYZE_EXTRA) rows.push({ voice: '(alt)', ...describe(rel, await load(rel)) });
  const { ranked, avg } = await assignCajon();
  for (const [g, arr] of ranked) {
    for (const it of arr) rows.push({ voice: `cajon hit${g}`, ...it.info });
    console.log(`cajon hit${g}: avg centroid ${Math.round(avg(arr, 'centroid'))} Hz, avg rms80 ${avg(arr, 'rms80Db').toFixed(1)} dB`);
  }
  console.table(rows);
}

async function build() {
  await mkdir(OUT_DIR, { recursive: true });
  const { ranked } = await assignCajon();
  // Lowest centroid = bass (centre of the front plate), highest = slap (edge).
  const bassGroup = ranked[0][1];
  const slapGroup = ranked[ranked.length - 1][1];
  const sortByLevel = (arr) => [...arr].sort((a, b) => a.info.rms80Db - b.info.rms80Db);
  const loud = (arr) => arr.filter((it) => /_(f|fff)_/.test(it.info.file)).map((it) => it.rel);
  const soft = (arr) => arr.filter((it) => /_(mp|p|pp)_/.test(it.info.file)).map((it) => it.rel);
  const cajonLayers = {
    'cajon:bass': [
      { maxVel: 0.6, files: soft(bassGroup) },
      { maxVel: 1, files: loud(bassGroup) },
    ],
    'cajon:slap': [
      { maxVel: 0.6, files: soft(slapGroup) },
      { maxVel: 1, files: loud(slapGroup) },
    ],
    // Ghost taps: the softest hits of the slap group.
    'cajon:tap': [{ maxVel: 1, files: sortByLevel(slapGroup).slice(0, 2).map((it) => it.rel) }],
  };
  console.log('Cajón roles:', { bass: bassGroup[0].info.file, slap: slapGroup[0].info.file });

  const manifest = {};
  let totalBytes = 0;
  for (const [voice, def] of Object.entries(VOICES)) {
    const layers = typeof def.layers === 'string' ? cajonLayers[def.layers] : def.layers;
    const rendered = [];
    for (const layer of layers) {
      const files = [];
      for (const src of layer.files) {
        let x;
        let sr;
        if (def.synth) {
          sr = 48000;
          x = synthKick(sr, src);
        } else {
          const w = await load(src);
          sr = w.sampleRate;
          x = w.mono;
        }
        const y = shape(x, sr, def);
        files.push({ y, sr, src });
      }
      // Level-match round robins inside a layer so alternating hits sound even.
      const levels = files.map((f) => Math.max(1e-6, rms(f.y, 0, Math.round(0.08 * f.sr))));
      const target = Math.exp(levels.reduce((s, l) => s + Math.log(l), 0) / levels.length);
      files.forEach((f, i) => {
        const g = target / levels[i];
        for (let k = 0; k < f.y.length; k++) f.y[k] *= g;
      });
      rendered.push({ maxVel: layer.maxVel, files });
    }
    // Normalise the voice so its loudest file peaks at -1 dBFS; keep relative levels.
    let maxPeak = 0;
    for (const l of rendered) for (const f of l.files) maxPeak = Math.max(maxPeak, peak(f.y));
    const gain = 0.891 / maxPeak;
    let maxLevel = 0;
    for (const l of rendered) {
      l.level = 0;
      for (const f of l.files) {
        for (let i = 0; i < f.y.length; i++) f.y[i] *= gain;
        l.level += rms(f.y, 0, Math.round(0.08 * f.sr)) / l.files.length;
      }
      maxLevel = Math.max(maxLevel, l.level);
    }
    manifest[voice] = { layers: [] };
    let idx = 0;
    for (const l of rendered) {
      const names = [];
      for (const f of l.files) {
        const name = `${voice}-${++idx}.wav`;
        const buf = writeWav16([f.y], f.sr);
        totalBytes += buf.length;
        await writeFile(path.join(OUT_DIR, name), buf);
        names.push(name);
      }
      manifest[voice].layers.push({ maxVel: l.maxVel, level: +(l.level / maxLevel).toFixed(3), files: names });
    }
  }

  const ts = `// Generated by scripts/build-samples.mjs. Do not edit by hand.
// Samples: Versilian Community Sample Library (VCSL), CC0 1.0. Kick: synthesised.
import type { VoiceId } from '../music/voices';

export interface SampleLayer {
  /** Highest velocity (0..1) this layer is used for. */
  maxVel: number;
  /** Loudness of this layer relative to the voice's loudest layer (0..1). */
  level: number;
  /** Round-robin files, relative to the samples folder. */
  files: string[];
}

export const SAMPLE_MANIFEST: Record<VoiceId, { layers: SampleLayer[] }> = ${JSON.stringify(manifest, null, 2)};
`;
  await mkdir(path.dirname(MANIFEST), { recursive: true });
  await writeFile(MANIFEST, ts);
  console.log(`Wrote ${Object.keys(manifest).length} voices, ${(totalBytes / 1024 / 1024).toFixed(2)} MB to public/samples`);
}

await mkdir(CACHE, { recursive: true });
if (ANALYZE) await analyze();
else await build();
