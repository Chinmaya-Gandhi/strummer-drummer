export const STYLE_IDS = [
  'pop',
  'rock',
  'ballad',
  'folk',
  'country',
  'funk',
  'reggae',
  'shuffle',
  'sixeight',
  'waltz',
  'bossa',
  'latin',
  'lofi',
  'disco',
  'keherwa',
  'dadra',
] as const;

export type StyleId = (typeof STYLE_IDS)[number];

/** The main instrument the drummer plays. Extra percussion is layered on top. */
export type InstrumentId = 'kit' | 'bongos' | 'cajon';

export type Intensity = 1 | 2 | 3;

export type Subdivision = 'quarter' | 'eighth' | 'sixteenth' | 'triplet';

/** What the analysis heard in the guitar part. */
export interface Feel {
  subdivision: Subdivision;
  /** 0 = straight, 1 = full triplet swing (only for straight-grid playing). */
  swing: number;
  /** Off-beat strums are accented more than on-beat ones (reggae skank, chops). */
  offbeat: boolean;
  /** Short, muted, choppy strums rather than ringing chords. */
  percussive: boolean;
  /** Average onsets per beat. */
  density: number;
}
