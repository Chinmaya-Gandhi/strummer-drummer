import type { VoiceId } from '../music/voices';

/**
 * Plain synthesised drum sounds, used only if a sample fails to load
 * (offline on a first visit, or a blocked request). Rough, but in time.
 */
export function synthVoice(voice: VoiceId, sampleRate: number): Float32Array<ArrayBuffer> {
  const sr = sampleRate;
  let seed = 12345;
  const noise = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x3fffffff - 1);
  const make = (sec: number) => new Float32Array(Math.round(sec * sr));
  const env = (t: number, decay: number, attack = 0.001) => (t < attack ? t / attack : Math.exp(-(t - attack) / decay));

  /** A pitched drum: sine with a downward pitch sweep. */
  const tone = (sec: number, f0: number, f1: number, sweep: number, decay: number, noiseAmt = 0.1) => {
    const out = make(sec);
    let ph = 0;
    for (let i = 0; i < out.length; i++) {
      const t = i / sr;
      const f = f1 + (f0 - f1) * Math.exp(-t / sweep);
      ph += (2 * Math.PI * f) / sr;
      out[i] = (Math.sin(ph) + noiseAmt * noise() * Math.exp(-t / 0.01)) * env(t, decay);
    }
    return out;
  };

  /** Noise through a one-pole high-pass (hp 0..1) with an envelope. */
  const hiss = (sec: number, decay: number, hp: number, attack = 0.001) => {
    const out = make(sec);
    let prev = 0;
    let y = 0;
    for (let i = 0; i < out.length; i++) {
      const x = noise();
      y = hp * (y + x - prev);
      prev = x;
      out[i] = y * env(i / sr, decay, attack);
    }
    return out;
  };

  const mix = (...parts: [Float32Array, number][]) => {
    const n = Math.max(...parts.map(([p]) => p.length));
    const out = new Float32Array(n);
    for (const [p, g] of parts) for (let i = 0; i < p.length; i++) out[i] += p[i] * g;
    return out;
  };

  /** Metallic: a few inharmonic square partials. */
  const metal = (sec: number, base: number, decay: number) => {
    const out = make(sec);
    const ratios = [1, 1.342, 1.2312, 1.6532, 1.9523, 2.1523];
    for (let i = 0; i < out.length; i++) {
      const t = i / sr;
      let s = 0;
      for (const r of ratios) s += Math.sign(Math.sin(2 * Math.PI * base * r * t));
      out[i] = (s / ratios.length) * env(t, decay);
    }
    return mix([out, 0.5], [hiss(sec, decay, 0.9), 0.5]);
  };

  switch (voice) {
    case 'kick':
      return tone(0.5, 160, 48, 0.035, 0.18, 0.3);
    case 'snare':
      return mix([hiss(0.3, 0.09, 0.7), 0.8], [tone(0.2, 240, 180, 0.02, 0.06, 0), 0.5]);
    case 'rim':
      return mix([tone(0.08, 1700, 1600, 0.01, 0.012, 0), 0.7], [hiss(0.06, 0.008, 0.9), 0.4]);
    case 'hatC':
      return metal(0.12, 420, 0.025);
    case 'hatO':
      return metal(0.6, 420, 0.18);
    case 'ride':
      return metal(1.4, 520, 0.5);
    case 'crash':
      return mix([hiss(2, 0.6, 0.85), 0.7], [metal(2, 380, 0.5), 0.4]);
    case 'tomHi':
      return tone(0.5, 260, 190, 0.05, 0.16, 0.2);
    case 'tomLo':
      return tone(0.6, 160, 110, 0.06, 0.2, 0.2);
    case 'clap': {
      const out = make(0.3);
      for (const d of [0, 0.011, 0.022]) {
        const h = hiss(0.3, d === 0.022 ? 0.07 : 0.006, 0.6);
        const o = Math.round(d * sr);
        for (let i = 0; i + o < out.length; i++) out[i + o] += h[i] * 0.7;
      }
      return out;
    }
    case 'bongoHi':
      return tone(0.25, 520, 430, 0.015, 0.07, 0.25);
    case 'bongoMute':
      return tone(0.12, 480, 420, 0.01, 0.025, 0.35);
    case 'bongoLo':
      return tone(0.3, 360, 300, 0.015, 0.09, 0.25);
    case 'cajonBass':
      return mix([tone(0.4, 120, 80, 0.02, 0.12, 0.2), 1], [hiss(0.1, 0.01, 0.3), 0.2]);
    case 'cajonSlap':
      return mix([hiss(0.25, 0.05, 0.75), 0.8], [tone(0.15, 300, 240, 0.01, 0.04, 0), 0.4]);
    case 'cajonTap':
      return hiss(0.1, 0.015, 0.7);
    case 'congaHi':
      return tone(0.4, 380, 340, 0.01, 0.12, 0.15);
    case 'congaLo':
      return tone(0.45, 250, 220, 0.01, 0.14, 0.15);
    case 'shaker':
      return hiss(0.12, 0.03, 0.95, 0.012);
    case 'tambourine':
      return mix([hiss(0.35, 0.09, 0.97), 0.6], [metal(0.35, 1800, 0.08), 0.3]);
    case 'cowbell': {
      const a = tone(0.35, 562, 562, 1, 0.09, 0);
      const b = tone(0.35, 845, 845, 1, 0.09, 0);
      return mix([a.map(Math.sign), 0.3], [b.map(Math.sign), 0.3]);
    }
    case 'clave':
      return tone(0.1, 2500, 2450, 0.01, 0.02, 0);
  }
}
