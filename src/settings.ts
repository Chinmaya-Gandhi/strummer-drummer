import { STYLE_IDS, type InstrumentId, type Intensity, type StyleId } from './music/types';
import type { RecFormat, RecTracks } from './audio/mixdown';

/** A groove saved for a one-tap start. */
export interface Favourite {
  style: StyleId;
  instrument: InstrumentId;
  bpm: number;
  energy: Intensity | 'auto';
}

export const MAX_FAVOURITES = 6;

export interface Settings {
  style: StyleId | 'auto';
  instrument: InstrumentId | 'auto';
  energy: Intensity | 'auto';
  /** Layer shakers, tambourine, congas and bells on top when the music lifts. */
  percussion: boolean;
  format: RecFormat;
  tracks: RecTracks;
  /** Drift with the player's tempo. */
  follow: boolean;
  /** Finish the song when the guitar stops, then wait for the next one. */
  autoStop: boolean;
  /** Count "3, 2, 1" with beeps before listening. */
  countIn: boolean;
  /** Round-trip delay in ms (measured or set by hand); null = estimate it. */
  latencyMs: number | null;
  /** Drums volume, 0..1.5. */
  volume: number;
  /** Grooves saved for a one-tap start, newest first. */
  favourites: Favourite[];
  /** Where the drum machine starts. */
  machineBpm: number;
}

export const DEFAULT_SETTINGS: Settings = {
  style: 'auto',
  instrument: 'auto',
  energy: 'auto',
  percussion: true,
  format: 'mp3',
  tracks: 'mix',
  follow: true,
  autoStop: true,
  countIn: true,
  latencyMs: null,
  volume: 0.9,
  favourites: [],
  machineBpm: 100,
};

const KEY = 'strummer-drummer:settings:v1';

const oneOf = <T>(v: unknown, options: readonly T[], fallback: T): T => (options.includes(v as T) ? (v as T) : fallback);

/** A stored favourite, if it still makes sense. */
function favourite(v: unknown): Favourite[] {
  if (!v || typeof v !== 'object') return [];
  const f = v as Record<string, unknown>;
  if (!STYLE_IDS.includes(f.style as StyleId) || !['kit', 'bongos', 'cajon'].includes(f.instrument as string)) return [];
  if (typeof f.bpm !== 'number' || !(f.bpm >= 40 && f.bpm <= 240)) return [];
  return [{ style: f.style as StyleId, instrument: f.instrument as InstrumentId, bpm: Math.round(f.bpm), energy: oneOf(f.energy, ['auto', 1, 2, 3] as const, 'auto') }];
}

export function loadSettings(): Settings {
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') ?? {};
  } catch {
    raw = {};
  }
  const d = DEFAULT_SETTINGS;
  const num = (v: unknown, lo: number, hi: number, fb: number) => (typeof v === 'number' && v >= lo && v <= hi ? v : fb);
  return {
    style: oneOf(raw.style, ['auto', ...STYLE_IDS] as const, d.style),
    instrument: oneOf(raw.instrument, ['auto', 'kit', 'bongos', 'cajon'] as const, d.instrument),
    energy: oneOf(raw.energy, ['auto', 1, 2, 3] as const, d.energy),
    percussion: typeof raw.percussion === 'boolean' ? raw.percussion : d.percussion,
    format: oneOf(raw.format, ['mp3', 'wav'] as const, d.format),
    tracks: oneOf(raw.tracks, ['mix', 'stems'] as const, d.tracks),
    follow: typeof raw.follow === 'boolean' ? raw.follow : d.follow,
    autoStop: typeof raw.autoStop === 'boolean' ? raw.autoStop : d.autoStop,
    countIn: typeof raw.countIn === 'boolean' ? raw.countIn : d.countIn,
    latencyMs: typeof raw.latencyMs === 'number' && raw.latencyMs >= 0 && raw.latencyMs <= 600 ? raw.latencyMs : null,
    volume: num(raw.volume, 0, 1.5, d.volume),
    favourites: Array.isArray(raw.favourites) ? raw.favourites.flatMap(favourite).slice(0, MAX_FAVOURITES) : [],
    machineBpm: Math.round(num(raw.machineBpm, 40, 240, d.machineBpm)),
  };
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode: settings just won't stick */
  }
}
