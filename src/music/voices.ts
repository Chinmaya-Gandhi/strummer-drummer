/** Every sound the drummer can play. */
export const VOICE_IDS = [
  'kick',
  'snare',
  'rim',
  'hatC',
  'hatO',
  'ride',
  'crash',
  'tomHi',
  'tomLo',
  'clap',
  'bongoHi',
  'bongoMute',
  'bongoLo',
  'cajonBass',
  'cajonSlap',
  'cajonTap',
  'congaHi',
  'congaLo',
  'shaker',
  'tambourine',
  'cowbell',
  'clave',
] as const;

export type VoiceId = (typeof VOICE_IDS)[number];

export interface VoiceMix {
  /** Linear gain at full velocity. */
  gain: number;
  /** Stereo position, -1 (left) .. 1 (right), from the listener's side. */
  pan: number;
  /** Std-dev of random timing offset in milliseconds (humanisation). */
  jitterMs: number;
}

/** Relative levels and placement: the "mix" of the virtual band. */
export const VOICE_MIX: Record<VoiceId, VoiceMix> = {
  kick: { gain: 1.0, pan: 0, jitterMs: 1 },
  snare: { gain: 0.78, pan: 0.02, jitterMs: 2 },
  rim: { gain: 0.72, pan: 0.02, jitterMs: 2 },
  hatC: { gain: 0.5, pan: -0.28, jitterMs: 3 },
  hatO: { gain: 0.42, pan: -0.28, jitterMs: 3 },
  ride: { gain: 0.42, pan: 0.32, jitterMs: 3 },
  crash: { gain: 0.45, pan: -0.35, jitterMs: 2 },
  tomHi: { gain: 0.72, pan: -0.15, jitterMs: 2 },
  tomLo: { gain: 0.78, pan: 0.22, jitterMs: 2 },
  clap: { gain: 0.5, pan: 0.08, jitterMs: 4 },
  bongoHi: { gain: 0.72, pan: 0.18, jitterMs: 3 },
  bongoMute: { gain: 0.62, pan: 0.18, jitterMs: 3 },
  bongoLo: { gain: 0.78, pan: -0.12, jitterMs: 3 },
  cajonBass: { gain: 1.0, pan: 0, jitterMs: 2 },
  cajonSlap: { gain: 0.8, pan: 0, jitterMs: 2 },
  cajonTap: { gain: 0.55, pan: 0, jitterMs: 4 },
  congaHi: { gain: 0.6, pan: -0.3, jitterMs: 3 },
  congaLo: { gain: 0.66, pan: 0.3, jitterMs: 3 },
  shaker: { gain: 0.34, pan: 0.38, jitterMs: 4 },
  tambourine: { gain: 0.34, pan: -0.4, jitterMs: 4 },
  cowbell: { gain: 0.32, pan: 0.3, jitterMs: 2 },
  clave: { gain: 0.38, pan: -0.25, jitterMs: 2 },
};

/** Closed hi-hat cuts off a ringing open hi-hat, like a real hi-hat pedal. */
export const CHOKES: Partial<Record<VoiceId, VoiceId[]>> = {
  hatC: ['hatO'],
};
