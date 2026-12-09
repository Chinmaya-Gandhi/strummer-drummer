import type { InstrumentId, StyleId } from './types';
import type { VoiceId } from './voices';

/**
 * One line of a drum pattern. `p` is a step string, one character per step:
 *   X = accent, x = normal, o = soft, g = ghost note, ? = soft and only half
 *   the time, . = rest. Spaces and | are ignored (use them to group beats).
 * A pattern may span several bars; it repeats.
 * `min`/`max` limit the layer to energy levels 1 (soft) .. 3 (full).
 */
export interface Layer {
  v: VoiceId;
  p: string;
  min?: 1 | 2 | 3;
  max?: 1 | 2 | 3;
}

export interface StyleDef {
  id: StyleId;
  name: string;
  /** One-line description for the picker. */
  blurb: string;
  beatsPerBar: 3 | 4;
  /** 4 = straight 16ths, 3 = triplets (shuffle, 12/8, 6/8). */
  stepsPerBeat: 3 | 4;
  /** Default main instrument when the instrument is on Auto. */
  instrument: InstrumentId;
  /** 8th-note swing, 0 (straight) .. 1 (full triplet), for 4-step grids. */
  swing?: number;
  /** 16th-note swing (lo-fi, hip-hop). */
  swing16?: number;
  /** Lay the backbeat back by this many milliseconds. */
  snareLateMs?: number;
  /** The guitar part usually lands on the "and" (reggae skank). */
  offbeatGuitar?: boolean;
  /** Typical tempo range (bpm), for the picker and auto choice. */
  tempo: [number, number];
  kit: Layer[];
  /** Explicit hand-percussion parts; otherwise derived from the kit part. */
  bongos?: Layer[];
  cajon?: Layer[];
  /** Extra percussion layered on top (when Extra percussion is on). */
  perc: Layer[];
}

const STYLE_LIST: StyleDef[] = [
  {
    id: 'pop',
    name: 'Pop',
    blurb: 'Steady backbeat, 8ths on the hats, shaker and claps when it lifts',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'kit',
    tempo: [85, 135],
    kit: [
      { v: 'kick', p: 'X... .... X... ....' },
      { v: 'kick', p: '.... .... ..x. ....', min: 2 },
      { v: 'kick', p: '.... ..o. .... ....', min: 3 },
      { v: 'rim', p: '.... x... .... x...', max: 1 },
      { v: 'snare', p: '.... X... .... X...', min: 2 },
      { v: 'hatC', p: 'x.o. x.o. x.o. x.o.', max: 2 },
      { v: 'hatC', p: 'xgog xgog xgog x...', min: 3 },
      { v: 'hatO', p: '.... .... .... ..o.', min: 3 },
    ],
    perc: [
      { v: 'shaker', p: 'xgog xgog xgog xgog', min: 2 },
      { v: 'clap', p: '.... x... .... x...', min: 3 },
      { v: 'tambourine', p: '.... x... .... x...', min: 3 },
    ],
  },
  {
    id: 'rock',
    name: 'Rock',
    blurb: 'Driving 8ths, big backbeat, ride and tambourine at full tilt',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'kit',
    tempo: [100, 170],
    kit: [
      { v: 'kick', p: 'X... .... X... ....' },
      { v: 'kick', p: '.... .... ..x. ....', min: 2 },
      { v: 'kick', p: '..x. .... .... ....', min: 3 },
      { v: 'snare', p: '.... X... .... X...' },
      { v: 'hatC', p: 'x.x. x.x. x.x. x.x.', max: 2 },
      { v: 'ride', p: 'x.x. x.x. x.x. x.x.', min: 3 },
    ],
    perc: [{ v: 'tambourine', p: 'x.x. x.x. x.x. x.x.', min: 3 }],
  },
  {
    id: 'ballad',
    name: 'Ballad',
    blurb: 'Gentle cross-stick and soft hats, opens up when you dig in',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'kit',
    tempo: [55, 85],
    kit: [
      { v: 'kick', p: 'X... .... .... ....' },
      { v: 'kick', p: '.... .... ..x. ....', min: 2 },
      { v: 'kick', p: '.... .... X... ....', min: 3 },
      { v: 'rim', p: '.... x... .... x...', max: 2 },
      { v: 'snare', p: '.... X... .... X...', min: 3 },
      { v: 'hatC', p: 'o.g. o.g. o.g. o.g.', max: 2 },
      { v: 'ride', p: 'x.o. x.o. x.o. x.o.', min: 3 },
    ],
    perc: [{ v: 'shaker', p: 'o.g. o.g. o.g. o.g.', min: 2 }],
  },
  {
    id: 'folk',
    name: 'Folk / Acoustic',
    blurb: 'Cajón groove with shaker and tambourine, made for strummers',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'cajon',
    tempo: [85, 145],
    kit: [
      { v: 'kick', p: 'X... .... X... ....' },
      { v: 'kick', p: '.... ..o. .... ....', min: 2 },
      { v: 'rim', p: '.... x... .... x...', max: 1 },
      { v: 'snare', p: '.... X... .... X...', min: 2 },
      { v: 'hatC', p: 'x.o. x.o. x.o. x.o.' },
    ],
    cajon: [
      { v: 'cajonBass', p: 'X... .... X... ....' },
      { v: 'cajonBass', p: '.... ..o. .... ....', min: 2 },
      { v: 'cajonBass', p: '.... .... .... ..o.', min: 3 },
      { v: 'cajonSlap', p: '.... X... .... X...' },
      { v: 'cajonTap', p: '..g. ..g. ..g. ..g.' },
      { v: 'cajonTap', p: '.g.g .g.g .g.g .g.g', min: 3 },
    ],
    perc: [
      { v: 'shaker', p: 'x.o. x.o. x.o. x.o.', max: 2 },
      { v: 'shaker', p: 'xgog xgog xgog xgog', min: 3 },
      { v: 'tambourine', p: '.... x... .... x...', min: 2 },
    ],
  },
  {
    id: 'country',
    name: 'Country',
    blurb: 'Boom-chick two-beat, train-beat snare at full energy',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'kit',
    tempo: [120, 200],
    kit: [
      { v: 'kick', p: 'X... .... X... ....' },
      { v: 'rim', p: '.... x... .... x...', max: 1 },
      { v: 'snare', p: '.... X... .... X...', min: 2 },
      { v: 'snare', p: 'g.g. ..g. g.g. ..g.', min: 3 },
      { v: 'hatC', p: 'x.o. x.o. x.o. x.o.' },
    ],
    perc: [
      { v: 'shaker', p: 'x.o. x.o. x.o. x.o.', min: 2 },
      { v: 'tambourine', p: '.... x... .... x...', min: 3 },
    ],
  },
  {
    id: 'funk',
    name: 'Funk',
    blurb: 'Syncopated kick, ghost notes and 16th hats',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'kit',
    tempo: [80, 120],
    kit: [
      { v: 'kick', p: 'X... ..x. ..X. ....' },
      { v: 'kick', p: '.... .... .... ..x.', min: 3 },
      { v: 'snare', p: '.... X... .... X...' },
      { v: 'snare', p: '.... ...g .g.. ...g', min: 2 },
      { v: 'hatC', p: 'x.x. x.x. x.x. x.x.', max: 1 },
      { v: 'hatC', p: 'xgxg xgxg xgxg xgxg', min: 2 },
      { v: 'hatO', p: '.... .... .... ..o.', min: 3 },
    ],
    perc: [
      { v: 'shaker', p: 'xgog xgog xgog xgog', min: 2 },
      { v: 'tambourine', p: '.... x... .... x...', min: 3 },
    ],
  },
  {
    id: 'reggae',
    name: 'Reggae',
    blurb: 'One-drop: kick and cross-stick on 3, your skank on the "and"',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'kit',
    swing: 0.2,
    offbeatGuitar: true,
    tempo: [60, 100],
    kit: [
      { v: 'kick', p: '.... .... X... ....' },
      { v: 'rim', p: '.... .... x... ....', max: 2 },
      { v: 'snare', p: '.... .... X... ....', min: 3 },
      { v: 'hatC', p: 'x.o. x.o. x.o. x.o.' },
      { v: 'hatC', p: '.g.. .g.. .g.. .g..', min: 3 },
    ],
    perc: [{ v: 'shaker', p: 'x.o. x.o. x.o. x.o.', min: 2 }],
  },
  {
    id: 'shuffle',
    name: 'Blues Shuffle',
    blurb: 'Swung triplet feel, backbeat on 2 and 4',
    beatsPerBar: 4,
    stepsPerBeat: 3,
    instrument: 'kit',
    tempo: [75, 150],
    kit: [
      { v: 'kick', p: 'X.. ... X.. ...' },
      { v: 'kick', p: '... ..o ... ..o', min: 3 },
      { v: 'rim', p: '... x.. ... x..', max: 1 },
      { v: 'snare', p: '... X.. ... X..', min: 2 },
      { v: 'hatC', p: 'x.o x.o x.o x.o', max: 2 },
      { v: 'ride', p: 'x.o x.o x.o x.o', min: 3 },
    ],
    perc: [
      { v: 'tambourine', p: '... x.. ... x..', min: 2 },
      { v: 'shaker', p: 'x.g x.g x.g x.g', min: 3 },
    ],
  },
  {
    id: 'sixeight',
    name: '6/8 Ballad',
    blurb: 'Rolling triplets for slow 6/8 and 12/8 songs',
    beatsPerBar: 4,
    stepsPerBeat: 3,
    instrument: 'kit',
    tempo: [45, 90],
    kit: [
      { v: 'kick', p: 'X.. ... ... ...' },
      { v: 'kick', p: '... ... X.. ...', min: 2 },
      { v: 'rim', p: '... x.. ... x..', max: 1 },
      { v: 'snare', p: '... X.. ... X..', min: 2 },
      { v: 'hatC', p: 'xgg xgg xgg xgg', max: 2 },
      { v: 'ride', p: 'xgg xgg xgg xgg', min: 3 },
    ],
    perc: [
      { v: 'shaker', p: 'xgg xgg xgg xgg', min: 2 },
      { v: 'tambourine', p: '... x.. ... x..', min: 3 },
    ],
  },
  {
    id: 'waltz',
    name: 'Waltz (3/4)',
    blurb: 'Oom-pah-pah: kick on 1, snare on 2 and 3',
    beatsPerBar: 3,
    stepsPerBeat: 4,
    instrument: 'kit',
    tempo: [80, 190],
    kit: [
      { v: 'kick', p: 'X... .... ....' },
      { v: 'rim', p: '.... x... o...', max: 1 },
      { v: 'snare', p: '.... x... o...', min: 2 },
      { v: 'hatC', p: 'x.o. x.o. x.o.' },
    ],
    cajon: [
      { v: 'cajonBass', p: 'X... .... ....' },
      { v: 'cajonSlap', p: '.... x... o...' },
      { v: 'cajonTap', p: '..g. ..g. ..g.' },
      { v: 'cajonTap', p: '.g.g .g.g .g.g', min: 3 },
    ],
    perc: [
      { v: 'shaker', p: 'x.o. x.o. x.o.', min: 2 },
      { v: 'tambourine', p: '.... x... x...', min: 3 },
    ],
  },
  {
    id: 'bossa',
    name: 'Bossa Nova',
    blurb: 'Bossa clave on cross-stick, soft kick and shaker',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'kit',
    tempo: [100, 150],
    kit: [
      { v: 'kick', p: 'X... ..x. X... ..x.' },
      { v: 'rim', p: 'x..x ..x. ..x. .x..' },
      { v: 'hatC', p: 'x.o. x.o. x.o. x.o.', max: 2 },
      { v: 'ride', p: 'x.o. x.o. x.o. x.o.', min: 3 },
    ],
    perc: [
      { v: 'shaker', p: 'xgog xgog xgog xgog', min: 2 },
      { v: 'congaHi', p: '.... .... .... x.x.', min: 3 },
    ],
  },
  {
    id: 'latin',
    name: 'Latin (Son)',
    blurb: 'Martillo on the bongos, son clave, shaker and congas',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'bongos',
    tempo: [85, 135],
    kit: [
      { v: 'kick', p: 'X... ..x. X... ..x.' },
      { v: 'rim', p: 'x..x ..x. ..x. x...' },
      { v: 'hatC', p: 'x.o. x.o. x.o. x.o.', max: 2 },
      { v: 'cowbell', p: 'X... x... X... x...', min: 3 },
    ],
    bongos: [
      { v: 'bongoMute', p: 'x.g. x.g. x.g. ....' },
      { v: 'bongoHi', p: '.... .... .... X...' },
      { v: 'bongoLo', p: '.... .... .... ..x.' },
      { v: 'bongoMute', p: '.g.g .g.g .g.g ...g', min: 3 },
    ],
    perc: [
      { v: 'shaker', p: 'x.o. x.o. x.o. x.o.' },
      { v: 'clave', p: 'x..x ..x. ..x. x...', min: 2 },
      { v: 'congaHi', p: '.... g... .... x.x.', min: 2 },
      { v: 'cowbell', p: 'X... x... X... x...', min: 3 },
    ],
  },
  {
    id: 'lofi',
    name: 'Lo-fi Hip-hop',
    blurb: 'Lazy swung boom-bap with a laid-back snare',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'kit',
    swing16: 0.55,
    snareLateMs: 14,
    tempo: [65, 98],
    kit: [
      { v: 'kick', p: 'X... .... ..X. ....' },
      { v: 'kick', p: '.... ...x .... ....', min: 2 },
      { v: 'kick', p: '.... .... .... .x..', min: 3 },
      { v: 'snare', p: '.... X... .... X...' },
      { v: 'hatC', p: 'x.o. x.o. x.o. x.o.', max: 2 },
      { v: 'hatC', p: 'xgo. xgog xgo. xgog', min: 3 },
    ],
    perc: [
      { v: 'shaker', p: 'x.o. x.o. x.o. x.o.', min: 2 },
      { v: 'clap', p: '.... x... .... x...', min: 3 },
    ],
  },
  {
    id: 'disco',
    name: 'Disco / Dance',
    blurb: 'Four on the floor, open hats on the "and", claps',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'kit',
    tempo: [105, 135],
    kit: [
      { v: 'kick', p: 'X... X... X... X...' },
      { v: 'snare', p: '.... X... .... X...' },
      { v: 'hatC', p: 'x.g. x.g. x.g. x.g.', max: 1 },
      { v: 'hatC', p: 'xg.g xg.g xg.g xg.g', min: 2 },
      { v: 'hatO', p: '..o. ..o. ..o. ..o.', min: 2 },
    ],
    perc: [
      { v: 'clap', p: '.... x... .... x...', min: 2 },
      { v: 'tambourine', p: 'xgog xgog xgog xgog', min: 3 },
    ],
  },
  {
    id: 'keherwa',
    name: 'Keherwa (8-beat)',
    blurb: 'Dha Ge Na Ti Na Ka Dhi Na on cajón: Bollywood and folk songs',
    beatsPerBar: 4,
    stepsPerBeat: 4,
    instrument: 'cajon',
    swing: 0.15,
    tempo: [70, 150],
    kit: [
      { v: 'kick', p: 'X.o. .... X.o. ....' },
      { v: 'rim', p: '.... x... .... x...', max: 1 },
      { v: 'snare', p: '.... X... .... X...', min: 2 },
      { v: 'hatC', p: 'x.o. x.o. x.o. x.o.' },
    ],
    // Theka mapped to strokes: Dha = bass + slap, Ge = soft bass, Na = slap,
    // Ti/Ka = finger taps, Dhi = bass + slap.
    cajon: [
      { v: 'cajonBass', p: 'X.o. .... .... x...' },
      { v: 'cajonSlap', p: 'o... x... o... o.x.' },
      { v: 'cajonTap', p: '.... ..o. ..g. ....' },
      { v: 'cajonTap', p: '.g.g .g.g .g.g .g.g', min: 3 },
    ],
    bongos: [
      { v: 'bongoLo', p: 'X.o. .... .... x...' },
      { v: 'bongoHi', p: '.... x... o... ..x.' },
      { v: 'bongoMute', p: '.... ..o. ..g. ....' },
      { v: 'bongoMute', p: '.g.g .g.g .g.g .g.g', min: 3 },
    ],
    perc: [
      { v: 'shaker', p: 'xgog xgog xgog xgog', min: 2 },
      { v: 'tambourine', p: '.... x... .... x...', min: 3 },
      { v: 'clap', p: '.... x... .... x...', min: 3 },
    ],
  },
  {
    id: 'dadra',
    name: 'Dadra (6-beat)',
    blurb: 'Dha Dhi Na Dha Tu Na: the lilting 6/8 of ghazals and folk songs',
    beatsPerBar: 4,
    stepsPerBeat: 3,
    instrument: 'cajon',
    tempo: [50, 100],
    kit: [
      { v: 'kick', p: 'X.. ... X.. ...' },
      { v: 'rim', p: '... x.. ... x..', max: 1 },
      { v: 'snare', p: '... X.. ... X..', min: 2 },
      { v: 'hatC', p: 'xgg xgg xgg xgg' },
    ],
    cajon: [
      { v: 'cajonBass', p: 'Xg. x.. xg. x..' },
      { v: 'cajonSlap', p: 'o.x ..x o.x ..x' },
      { v: 'cajonTap', p: '... .o. ... .o.' },
      { v: 'cajonTap', p: '.g. ... .g. ...', min: 3 },
    ],
    bongos: [
      { v: 'bongoLo', p: 'X.. x.. x.. x..' },
      { v: 'bongoHi', p: '..x ..x ..x ..x' },
      { v: 'bongoMute', p: '.o. .o. .o. .o.' },
    ],
    perc: [
      { v: 'shaker', p: 'xgg xgg xgg xgg', min: 2 },
      { v: 'tambourine', p: '... x.. ... x..', min: 3 },
    ],
  },
];

export const STYLES: Record<StyleId, StyleDef> = Object.fromEntries(STYLE_LIST.map((s) => [s.id, s])) as Record<
  StyleId,
  StyleDef
>;

export const STYLE_ORDER: StyleId[] = STYLE_LIST.map((s) => s.id);

export const INSTRUMENT_NAMES: Record<InstrumentId, string> = {
  kit: 'Drum kit',
  bongos: 'Bongos',
  cajon: 'Cajón',
};
