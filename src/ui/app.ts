import { JamController, type JamInfo, type JamState } from '../app/controller';
import { MIN_STRUMS } from '../app/practice';
import { MicError } from '../audio/engine';
import type { RecordedTrack } from '../audio/mixdown';
import { peaks, trimMp3, trimWav } from '../audio/trim';
import { INSTRUMENT_NAMES, STYLES, STYLE_ORDER } from '../music/styles';
import type { Intensity, StyleId } from '../music/types';
import { MAX_LISTEN_SEC } from '../dsp/analyzer';
import { MAX_FAVOURITES, type Favourite, type Settings } from '../settings';
import { qrEncode, qrPath, type QrMatrix } from './qr';
import { BeatDots, GrooveView, Orb } from './visuals';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const $$ = <T extends HTMLElement = HTMLElement>(sel: string) => [...document.querySelectorAll<T>(sel)];
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

type Opt<T> = { value: T; label: string; title?: string };

const ENERGY_NAMES: Record<Intensity, string> = { 1: 'soft', 2: 'medium', 3: 'full' };

/** Styles in the order people most likely want them: everyday grooves first. */
const LIKELY: StyleId[] = ['pop', 'rock', 'ballad', 'folk', 'country', 'shuffle', 'waltz', 'reggae', 'funk', 'lofi', 'sixeight', 'disco'];
const CHIP_ORDER: StyleId[] = [...LIKELY.filter((id) => STYLE_ORDER.includes(id)), ...STYLE_ORDER.filter((id) => !LIKELY.includes(id))];

/** The start screen's style groups (Auto comes first, on its own). */
const STYLE_GROUPS: [string, StyleId[]][] = [
  ['Western', ['pop', 'rock', 'ballad', 'folk', 'country', 'shuffle', 'waltz', 'sixeight', 'funk', 'lofi', 'disco']],
  ['Latin & Caribbean', ['bossa', 'latin', 'reggae']],
  ['Indian', ['keherwa', 'dadra']],
];

const MIC_HELP: Record<string, string> = {
  denied: 'Microphone blocked. Allow it from the icon in the address bar, then tap Start again. Or tap Drum machine: it plays without the mic.',
  notfound: 'No microphone found. Plug one in, or use a phone or laptop with a built-in mic. Or tap Drum machine: it plays without one.',
  busy: 'The microphone is in use by another app. Close that app and try again. Or tap Drum machine: it plays without the mic.',
  insecure: 'Open this page over https to use the microphone.',
  unsupported: "This browser can't do live audio. Try the latest Chrome, Edge, Firefox or Safari.",
};

export function startApp(jam: JamController): void {
  const s = jam.settings;
  const refreshers: (() => void)[] = [];
  const refreshAll = () => refreshers.forEach((f) => f());

  // ---------- No selecting or copying ----------
  // Long-pressing text on a phone selects it and pops up a search or copy menu
  // in the middle of a song. Only fields and links keep their menus.
  const keepsMenu = (t: EventTarget | null) => t instanceof Element && !!t.closest('input, textarea, a, audio, .selectable');
  document.addEventListener('contextmenu', (e) => {
    if (!keepsMenu(e.target)) e.preventDefault();
  });
  document.addEventListener('selectstart', (e) => {
    if (!keepsMenu(e.target)) e.preventDefault();
  });

  // ---------- Toast ----------
  const toastEl = $('#toast');
  let toastTimer = 0;
  const toast = (text: string, error = false, ms = 3200) => {
    toastEl.textContent = text;
    toastEl.classList.toggle('error', error);
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastEl.classList.remove('show'), ms);
  };

  // ---------- Generic controls ----------
  const jamming = () => jam.state === 'listening' || jam.state === 'playing';
  /** In a jam: counting in, listening, playing or paused. */
  const live = () => jamming() || jam.state === 'countdown' || jam.state === 'paused' || jam.state === 'resuming';

  function seg<T extends string | number>(name: string, opts: Opt<T>[], get: () => T, set: (v: T) => void, chips = false) {
    for (const el of $$(`[data-control="${name}"]`)) {
      el.replaceChildren(
        ...opts.map((o) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = chips ? 'chip' : '';
          b.dataset.value = String(o.value);
          b.innerHTML = o.label;
          if (o.title) b.title = o.title;
          b.addEventListener('click', () => {
            set(o.value);
            refreshAll();
          });
          return b;
        }),
      );
    }
    refreshers.push(() => {
      for (const el of $$(`[data-control="${name}"]`)) {
        for (const b of el.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.value === String(get())));
      }
    });
  }

  let lastInfo: JamInfo | null = null;
  /** This jam's groove, for Save as favourite (none until the drums play). */
  let grooveInfo: JamInfo | null = null;
  const styleOpts: Opt<Settings['style']>[] = [
    { value: 'auto', label: 'Auto', title: 'Pick a style from how you play' },
    ...CHIP_ORDER.map((id) => ({ value: id, label: STYLES[id].name, title: STYLES[id].blurb })),
  ];
  seg('style', styleOpts, () => s.style, (v) => {
    s.style = v;
    jam.applySettings();
  }, true);
  refreshers.push(() => {
    // Show what Auto picked.
    for (const b of $$<HTMLButtonElement>('[data-control="style"] button[data-value="auto"]')) {
      const det = lastInfo?.detected;
      b.innerHTML = det && s.style === 'auto' ? `Auto <small>· ${STYLES[det].name}</small>` : 'Auto';
    }
  });
  // The start screen shows every style, in groups (the jam screen's row scrolls).
  {
    const home = $('#screen-home [data-control="style"]');
    const chip = (v: string) => home.querySelector<HTMLButtonElement>(`button[data-value="${v}"]`);
    const placed = new Set<string>(['auto']);
    const group = (label: string, ids: StyleId[]) => {
      const g = document.createElement('div');
      g.className = 'chip-group';
      const h = document.createElement('span');
      h.className = 'chip-group-label';
      h.textContent = label;
      g.append(h, ...ids.map(chip).filter((b): b is HTMLButtonElement => b !== null));
      for (const id of ids) placed.add(id);
      return g;
    };
    const first = document.createElement('div');
    first.className = 'chip-group';
    const hint = document.createElement('span');
    hint.className = 'chip-hint';
    hint.textContent = 'picks one from how you play';
    first.append(chip('auto')!, hint);
    const groups = STYLE_GROUPS.map(([label, ids]) => group(label, ids));
    // A style not in a group yet goes with the first group.
    for (const b of home.querySelectorAll<HTMLButtonElement>('button')) if (!placed.has(b.dataset.value!)) groups[0].append(b);
    home.replaceChildren(first, ...groups);
  }
  // Style rows scroll sideways: with a mouse wheel too, and the chosen one in view;
  // a fade at an edge shows there is more that way.
  for (const row of $$('.chips.scroll')) {
    const edges = () => {
      const max = row.scrollWidth - row.clientWidth;
      row.classList.toggle('more-left', row.scrollLeft > 4);
      row.classList.toggle('more-right', row.scrollLeft < max - 4);
    };
    row.addEventListener('scroll', edges, { passive: true });
    new ResizeObserver(edges).observe(row);
    row.addEventListener(
      'wheel',
      (e) => {
        if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || row.scrollWidth <= row.clientWidth) return;
        e.preventDefault();
        row.scrollLeft += e.deltaY;
      },
      { passive: false },
    );
  }
  const showChosenStyle = () => {
    const chosen = $('#screen-jam').querySelector<HTMLElement>('.chips [aria-pressed="true"]');
    chosen?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  };

  seg<Settings['instrument']>(
    'instrument',
    [
      { value: 'auto', label: 'Auto' },
      { value: 'kit', label: INSTRUMENT_NAMES.kit },
      { value: 'bongos', label: INSTRUMENT_NAMES.bongos },
      { value: 'cajon', label: INSTRUMENT_NAMES.cajon },
    ],
    () => s.instrument,
    (v) => {
      s.instrument = v;
      jam.applySettings();
    },
  );

  seg<string>(
    'energy',
    [
      { value: 'auto', label: 'Auto', title: 'Follows how hard you play' },
      { value: '1', label: 'Soft' },
      { value: '2', label: 'Mid', title: 'Medium' },
      { value: '3', label: 'Full' },
    ],
    () => String(s.energy),
    (v) => {
      s.energy = v === 'auto' ? 'auto' : (Number(v) as Intensity);
      jam.applySettings();
    },
  );

  // Chorus: the groove a notch up until it's tapped again.
  const chorusBtn = $<HTMLButtonElement>('#btn-chorus');
  const toggleChorus = () => {
    const on = !jam.chorus;
    jam.setChorus(on);
    toast(on ? 'Chorus: a fill, then the groove lifts on “1”.' : 'Back to the verse on the next “1”.', false, 1600);
  };
  chorusBtn.addEventListener('click', toggleChorus);
  refreshers.push(() => {
    chorusBtn.setAttribute('aria-pressed', String(jam.chorus));
    chorusBtn.disabled = jam.state !== 'playing' && jam.state !== 'paused' && jam.state !== 'resuming';
  });

  const recNote = () => {
    if (live()) toast('Recording settings apply to your next jam.');
  };
  seg<Settings['format']>(
    'format',
    [
      { value: 'mp3', label: 'MP3' },
      { value: 'wav', label: 'WAV' },
    ],
    () => s.format,
    (v) => {
      s.format = v;
      jam.save();
      recNote();
    },
  );
  seg<Settings['tracks']>(
    'tracks',
    [
      { value: 'mix', label: 'One mix' },
      { value: 'stems', label: 'Separate tracks' },
    ],
    () => s.tracks,
    (v) => {
      s.tracks = v;
      jam.save();
      recNote();
    },
  );

  for (const key of ['percussion', 'follow', 'autoStop', 'countIn'] as const) {
    for (const input of $$<HTMLInputElement>(`[data-toggle="${key}"]`)) {
      input.addEventListener('change', () => {
        s[key] = input.checked;
        jam.applySettings();
        refreshAll();
      });
    }
    refreshers.push(() => $$<HTMLInputElement>(`[data-toggle="${key}"]`).forEach((i) => (i.checked = s[key])));
  }

  // On the jam screen and in Settings (a phone's jam screen leaves it to Settings).
  const volumes = $$<HTMLInputElement>('[data-volume]');
  for (const v of volumes) {
    v.addEventListener('input', () => {
      s.volume = Number(v.value);
      jam.applySettings();
      for (const o of volumes) if (o !== v) o.value = v.value;
    });
  }
  refreshers.push(() => volumes.forEach((v) => (v.value = String(s.volume))));

  // ---------- Settings dialog ----------
  const dialog = $<HTMLDialogElement>('#settings');
  const latency = $<HTMLInputElement>('#latency');
  const latencyOut = $<HTMLOutputElement>('#latency-out');
  const showLatency = () => {
    const ms = s.latencyMs ?? Math.round(jam.rt * 1000);
    latency.value = String(ms);
    latencyOut.textContent = s.latencyMs === null ? `auto · ${ms} ms` : `${ms} ms`;
  };
  refreshers.push(showLatency);
  latency.addEventListener('input', () => {
    jam.setLatency(Number(latency.value));
    showLatency();
  });
  $('#btn-latency-auto').addEventListener('click', () => {
    jam.setLatency(null);
    showLatency();
  });
  const measure = $<HTMLButtonElement>('#btn-measure');
  measure.addEventListener('click', async () => {
    if (live() || jam.state === 'starting' || jam.state === 'saving') {
      toast('Stop the jam first, then measure.');
      return;
    }
    measure.disabled = true;
    measure.textContent = 'Listening for clicks…';
    try {
      const rt = await jam.measureLatency();
      if (rt === null) toast("Couldn't hear the clicks clearly. Turn the volume up, keep it quiet, and try again.", true, 5000);
      else toast(`Measured ${Math.round(rt * 1000)} ms. Saved.`);
    } catch (err) {
      showError(err as Error);
    } finally {
      measure.disabled = false;
      measure.textContent = 'Measure with speaker';
      showLatency();
    }
  });
  $('#btn-settings').addEventListener('click', () => {
    refreshAll();
    dialog.showModal();
  });
  const help = $<HTMLDialogElement>('#help');
  $('#btn-help').addEventListener('click', () => help.showModal());
  const support = $<HTMLDialogElement>('#support');
  $('#btn-support').addEventListener('click', () => {
    drawQr();
    support.showModal();
  });
  for (const d of [dialog, help, support]) {
    d.addEventListener('click', (e) => {
      if (e.target === d) d.close();
    });
  }

  // ---------- Support: a UPI QR code, and the ID to copy ----------
  const qrBox = $('.qr-box');
  let qr: QrMatrix | null = null;
  function drawQr(): QrMatrix {
    if (qr) return qr;
    qr = qrEncode(qrBox.dataset.upi!);
    const n = qr.length + 8;
    const svg = $('#upi-qr');
    svg.setAttribute('viewBox', `0 0 ${n} ${n}`);
    svg.innerHTML = `<rect width="${n}" height="${n}" fill="#fff"/><path d="${qrPath(qr)}" fill="#000"/>`;
    return qr;
  }
  $('#btn-save-qr').addEventListener('click', () => {
    const m = drawQr();
    const scale = 12;
    const n = (m.length + 8) * scale;
    const c = document.createElement('canvas');
    c.width = c.height = n;
    const g = c.getContext('2d')!;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, n, n);
    g.fillStyle = '#000';
    m.forEach((row, y) => row.forEach((dark, x) => dark && g.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale)));
    c.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'strummer-drummer-upi-qr.png';
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }, 'image/png');
  });
  for (const b of $$<HTMLButtonElement>('[data-copy]')) {
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy!);
        b.textContent = 'Copied';
        setTimeout(() => (b.textContent = 'Copy'), 1600);
      } catch {
        toast('Copying did not work here. Press and hold the text to copy it.', true);
      }
    });
  }

  // ---------- Screens ----------
  const screens: Record<string, HTMLElement> = {
    home: $('#screen-home'),
    jam: $('#screen-jam'),
    saving: $('#screen-saving'),
    review: $('#screen-review'),
  };
  const show = (name: keyof typeof screens) => {
    // A new screen starts at the top, so the count-in and the orb are in view.
    if (document.body.dataset.screen !== name) window.scrollTo({ top: 0, behavior: 'instant' });
    document.body.dataset.screen = name;
    for (const [k, el] of Object.entries(screens)) el.hidden = k !== name;
    if (name === 'jam') requestAnimationFrame(showChosenStyle);
  };

  const startBtn = $<HTMLButtonElement>('#btn-start');
  const listenView = $('#listen-view');
  const playView = $('#play-view');
  const badge = $('#state-badge');
  const hint = $('#jam-hint');
  const listenTitle = $('#listen-title');
  const listenSub = $('#listen-sub');
  const orbText = $('#orb-text');
  const stopLabel = $('#btn-stop .stop-label');
  const pauseBtn = $<HTMLButtonElement>('#btn-pause');
  const pauseLabel = $('#btn-pause .pause-label');
  const pauseIcon = $('#btn-pause use');
  const endBtns = $$<HTMLButtonElement>('[data-end]');
  const overlay = $('#overlay');
  const overlayTitle = $('#overlay-title');
  const overlaySub = $('#overlay-sub');
  const recLabel = $('#rec-label');
  const bpmOut = $<HTMLOutputElement>('#bpm');
  const nowPlaying = $('#now-playing');
  const recTime = $('#rec-time');
  const stopLine = $('#stopline');
  const stopBar = stopLine.querySelector('i')!;
  const orb = new Orb($<HTMLCanvasElement>('#orb'));
  const groove = new GrooveView($<HTMLCanvasElement>('#groove'));
  const dots = new BeatDots($('#beats'));

  let heardOnset = false;
  let lastEstimate = 0;
  let maxLevel = 0;
  let listenShownAt = 0;
  let enteredBar = false;
  /** Just counted in: "Go!" stays up until the first strum. */
  let counted = false;
  let goTimer = 0;
  /** The hint to go back to when the red line goes away. */
  let baseHint = '';
  /** Coming back from a pause: the groove view carries on where it was. */
  let resumed = false;
  const setHint = (text: string) => {
    if (hint.textContent !== text) hint.textContent = text;
  };
  const bigTitle = (text: string) => {
    listenTitle.textContent = text;
    orbText.classList.add('count');
    // Restart the pop.
    listenTitle.classList.remove('pop');
    void listenTitle.offsetWidth;
    listenTitle.classList.add('pop');
  };
  const smallTitle = (text: string, sub: string) => {
    clearTimeout(goTimer);
    orbText.classList.remove('count');
    listenTitle.classList.remove('pop');
    listenTitle.textContent = text;
    listenSub.textContent = sub;
  };
  const showOverlay = (title: string, sub: string, count = false) => {
    overlay.hidden = false;
    overlay.classList.toggle('count', count);
    overlayTitle.textContent = title;
    overlaySub.textContent = sub;
    if (count) {
      overlayTitle.classList.remove('pop');
      void overlayTitle.offsetWidth;
      overlayTitle.classList.add('pop');
    }
  };

  /** The dock: what Pause and End can do right now. */
  const refreshDock = () => {
    const st = jam.state;
    const paused = st === 'paused';
    pauseLabel.textContent = paused ? 'Resume' : 'Pause';
    pauseIcon.setAttribute('href', paused ? '#i-play' : '#i-pause');
    pauseBtn.classList.toggle('resume', paused);
    pauseBtn.disabled = !(jamming() || paused || st === 'resuming') || jam.ringingOut;
    const canEnd = st === 'playing' && !jam.ringingOut;
    const active = jam.finaleBars;
    for (const b of endBtns) {
      b.disabled = !canEnd;
      b.setAttribute('aria-pressed', String(active === Number(b.dataset.end)));
    }
  };
  refreshers.push(refreshDock);

  /** The words above and below the mic on the round Start button. */
  const startWords = (top: string, bottom: string) => {
    startBtn.querySelector('.start-label')!.textContent = top;
    startBtn.querySelector('.start-sub')!.textContent = bottom;
  };

  jam.onState = (st: JamState) => {
    document.body.dataset.state = st;
    if (st === 'starting') grooveInfo = null;
    startBtn.removeAttribute('aria-busy');
    if (st !== 'paused' && st !== 'resuming') overlay.hidden = true;
    switch (st) {
      case 'idle':
        show('home');
        break;
      case 'starting':
        startBtn.setAttribute('aria-busy', 'true');
        startWords('Opening', 'the mic…');
        break;
      case 'countdown':
        show('jam');
        listenView.hidden = false;
        playView.hidden = true;
        badge.textContent = 'Get ready';
        bigTitle('3');
        listenSub.textContent = 'Get ready to play';
        setHint((baseHint = 'Start on the high beep: strum, sing, hum or play.'));
        orb.progress = 0;
        loop();
        break;
      case 'listening':
        show('jam');
        listenView.hidden = false;
        playView.hidden = true;
        badge.textContent = 'Listening';
        if (counted) {
          bigTitle('Go!');
          listenSub.textContent = 'Play, sing or hum in time';
          goTimer = window.setTimeout(() => smallTitle('Listening…', 'Play, sing or hum in time'), 2500);
        } else smallTitle('Listening…', 'Play, sing or hum in time');
        counted = false;
        resumed = false;
        setHint((baseHint = ''));
        heardOnset = false;
        lastEstimate = 0;
        maxLevel = 0;
        listenShownAt = performance.now();
        orb.progress = 0;
        loop();
        break;
      case 'playing':
        // The drum machine comes straight here from the home screen.
        show('jam');
        listenView.hidden = true;
        playView.hidden = false;
        badge.textContent = 'Playing';
        if (!enteredBar || !resumed) {
          groove.reset();
          dots.clear();
          enteredBar = false;
          setHint((baseHint = 'Locked on. The drums come in on your next “1”.'));
        }
        resumed = false;
        loop();
        break;
      case 'paused':
        badge.textContent = 'Paused';
        showOverlay('Paused', 'Drums and recording are paused. Resume counts one bar, then the drums come back in on “1”.');
        loop();
        break;
      case 'resuming':
        badge.textContent = 'Get ready';
        resumed = true;
        showOverlay('…', 'Back in on “1”', true);
        loop();
        break;
      case 'saving':
        show('saving');
        break;
      case 'review':
        showReview();
        show('review');
        break;
    }
    if (st !== 'starting') startWords('Start', 'jamming');
    stopLabel.textContent = st === 'countdown' ? 'Cancel' : 'Stop & listen back';
    recLabel.textContent = st === 'paused' || st === 'resuming' ? 'PAUSED' : 'REC';
    if (st !== 'listening') clearTimeout(goTimer);
    refreshAll();
  };
  jam.onLevel = (rms) => {
    orb.setLevel(rms);
    maxLevel = Math.max(maxLevel, rms);
  };
  jam.onOnset = (strength) => {
    if (jam.state !== 'listening') return;
    orb.onset(strength);
    if (!heardOnset) {
      heardOnset = true;
      smallTitle('Finding the beat…', 'Keep going');
    }
  };
  jam.onCount = (n) => {
    if (jam.state === 'resuming') {
      if (n > 0) showOverlay(String(n), 'Back in on “1”', true);
      else showOverlay('Go!', 'Play on the high beep', true);
      return;
    }
    if (n > 0) bigTitle(String(n));
    else counted = true;
  };
  jam.onEstimate = (bpm) => {
    lastEstimate = bpm;
    listenSub.textContent = `Hearing about ${Math.round(bpm)} BPM`;
  };
  jam.onInfo = (info) => {
    document.body.toggleAttribute('data-practice', info.practice);
    const changedBeats = lastInfo?.beatsPerBar !== info.beatsPerBar;
    lastInfo = info;
    bpmOut.textContent = String(Math.round(info.bpm));
    const st = STYLES[info.style];
    nowPlaying.innerHTML = `<b>${st.name}</b> · ${INSTRUMENT_NAMES[info.instrument]} · ${info.beatsPerBar}/4 · ${ENERGY_NAMES[info.intensity]}${info.chorus ? ' · chorus' : ''}${info.machine ? (info.practice ? ' · practice' : ' · drum machine') : ''}`;
    grooveInfo = info;
    // The drum machine starts next time where it was left.
    if (info.machine && Math.round(info.bpm) !== s.machineBpm) {
      s.machineBpm = Math.round(info.bpm);
      jam.save();
    }
    if (changedBeats) dots.setBeats(info.beatsPerBar);
    refreshAll();
  };
  jam.onFinale = (bars) => {
    refreshDock();
    if (bars) toast(`Big finish in ${bars} bar${bars > 1 ? 's' : ''}. Tap it again to carry on.`, false, 2600);
  };
  jam.onMessage = (text) => toast(text, false, 4200);

  // The demo on the start screen: a strummed guitar, then the drums coming in.
  const demoBtn = $<HTMLButtonElement>('#btn-demo');
  const demoTime = $('#demo-time');
  const demoSec = Number(demoBtn.dataset.sec) || 15;
  let demo: HTMLAudioElement | null = null;
  const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const showDemo = () => {
    const playing = !!demo && !demo.paused;
    const len = demo && Number.isFinite(demo.duration) ? demo.duration : demoSec;
    const at = demo?.currentTime ?? 0;
    demoBtn.setAttribute('aria-pressed', String(playing));
    demoBtn.querySelector('use')!.setAttribute('href', playing ? '#i-pause' : '#i-play');
    demoBtn.style.setProperty('--p', (at / len).toFixed(3));
    demoTime.textContent = clock(Math.round(len - at));
  };
  demoBtn.addEventListener('click', () => {
    if (!demo) {
      demo = new Audio(`${import.meta.env.BASE_URL}demo/demo.mp3`);
      for (const ev of ['play', 'pause', 'timeupdate', 'loadedmetadata']) demo.addEventListener(ev, showDemo);
      demo.addEventListener('ended', () => {
        demo!.currentTime = 0;
        showDemo();
      });
    }
    if (demo.paused) void demo.play().catch(() => toast("The demo couldn't play here.", true));
    else demo.pause();
    showDemo();
  });
  for (const sel of ['#btn-start', '#btn-machine', '#btn-practice', '#favs']) $(sel).addEventListener('click', () => demo?.pause());
  jam.onError = (err) => showError(err);

  function showError(err: Error) {
    if (err instanceof MicError) toast(MIC_HELP[err.kind] ?? err.message, true, 7000);
    else toast(`Something went wrong: ${err.message}`, true, 6000);
    console.error(err);
  }

  // ---------- Buttons ----------
  const togglePause = () => {
    if (jam.state === 'paused') void jam.resume();
    else jam.pause();
  };
  startBtn.addEventListener('click', () => void jam.start());
  $('#btn-stop').addEventListener('click', () => void jam.stop());
  pauseBtn.addEventListener('click', togglePause);
  overlay.addEventListener('click', () => {
    if (jam.state === 'paused') void jam.resume();
  });
  for (const b of endBtns) b.addEventListener('click', () => jam.endIn(Number(b.dataset.end)));
  $('#btn-relisten').addEventListener('click', () => {
    jam.relisten();
    toast('Listening again: play and the drums will rejoin.');
  });
  $('#btn-one').addEventListener('click', () => {
    jam.moveOne();
    toast('“1” moved one beat later');
  });
  const onTap = () => {
    const msg = jam.tap();
    if (msg) toast(msg, false, 1200);
  };
  $('#btn-tap').addEventListener('click', onTap);
  $('#btn-tap-listen').addEventListener('click', onTap);
  // The orb while listening, and the groove while playing, are tap pads too.
  for (const pad of [$('#orb-pad'), $('#groove-pad')]) {
    pad.addEventListener('pointerdown', (e) => {
      if (e.button === 0 && jamming()) onTap();
    });
  }

  for (const b of $$<HTMLButtonElement>('[data-tempo]')) {
    const v = b.dataset.tempo!;
    if (v === 'half' || v === 'double') {
      b.addEventListener('click', () => jam.scaleTempo(v === 'half' ? 0.5 : 2));
      continue;
    }
    holdToRepeat(b, Number(v) > 0 ? 1 : -1);
  }

  /**
   * − and +: a press is one BPM. Held, it keeps going one at a time, then
   * jumps to the next multiple of ten.
   */
  function holdToRepeat(b: HTMLButtonElement, dir: 1 | -1) {
    let timer = 0;
    let n = 0;
    const step = () => {
      n++;
      const bpm = jam.bpm;
      if (n <= 8 || bpm === null) jam.nudgeTempo(dir);
      else jam.setTempo(dir > 0 ? Math.floor(bpm / 10 + 1e-6) * 10 + 10 : Math.ceil(bpm / 10 - 1e-6) * 10 - 10);
      timer = window.setTimeout(step, n < 8 ? 90 : 260);
    };
    const end = () => {
      clearTimeout(timer);
      timer = 0;
      b.classList.remove('held');
    };
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      b.setPointerCapture(e.pointerId);
      b.classList.add('held');
      n = 0;
      jam.nudgeTempo(dir);
      clearTimeout(timer);
      timer = window.setTimeout(step, 420);
    });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) b.addEventListener(ev, end);
    // The keyboard (Enter or Space on the button) clicks without a pointer.
    b.addEventListener('click', (e) => {
      if (e.detail === 0) jam.nudgeTempo(dir);
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || dialog.open || help.open || support.open || e.repeat) return;
    const onButton = e.target instanceof HTMLButtonElement;
    if (e.code === 'Space' && !onButton) {
      if (jam.state === 'idle' || jam.state === 'review') {
        e.preventDefault();
        void jam.start();
      } else if (jamming() || jam.state === 'paused' || jam.state === 'resuming') {
        e.preventDefault();
        togglePause();
      }
    } else if (e.code === 'Escape' && live()) void jam.stop();
    else if (e.key === 't' && jamming()) onTap();
    else if (e.key === 'c' && jam.state === 'playing') toggleChorus();
    else if ((e.key === '1' || e.key === '2' || e.key === '4') && jam.state === 'playing') jam.endIn(Number(e.key));
  });

  // ---------- The mic bar ----------
  const micMeterEl = $('#mic-meter');
  const micFill = $('#mic-fill');
  const micHeard = $('#mic-heard');
  const micQuiet = $('#mic-quiet');
  let micShown = 0;
  let heardShown = 0;
  /** Your playing as the drums hear it (dBFS, -60 to 0), what the microphone hears, and the mark under which you count as quiet. */
  function drawMic() {
    const m = jam.micMeter();
    const pos = (x: number) => clamp((20 * Math.log10(Math.max(x, 1e-6)) + 60) / 60, 0, 1);
    const target = pos(m.rms);
    // Up at once, down gently, like a level meter.
    micShown = target > micShown ? target : micShown + (target - micShown) * 0.12;
    micFill.style.transform = `scaleX(${micShown.toFixed(3)})`;
    // Behind it, faint: everything the microphone hears, the drums included.
    const heard = Math.max(target, pos(m.heard));
    heardShown = heard > heardShown ? heard : heardShown + (heard - heardShown) * 0.12;
    micHeard.style.transform = `scaleX(${heardShown.toFixed(3)})`;
    micQuiet.hidden = m.quietRms === null;
    if (m.quietRms !== null) micQuiet.style.left = `${(pos(m.quietRms) * 100).toFixed(1)}%`;
    micMeterEl.classList.toggle('quiet', m.quiet);
  }

  // ---------- Animation loop ----------
  let raf = 0;
  let lastClock = '';
  function loop() {
    cancelAnimationFrame(raf);
    const frame = () => {
      const st = jam.state;
      if (st !== 'countdown' && st !== 'listening' && st !== 'playing' && st !== 'paused' && st !== 'resuming') return;
      raf = requestAnimationFrame(frame);
      if (st === 'countdown') {
        // The ring fills up to the beep.
        orb.progress = Math.max(0.001, 1 - jam.countLeft / 3);
        orb.draw();
        return;
      }
      const sec = Math.floor(jam.jamSeconds);
      const clock = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
      if (clock !== lastClock) recTime.textContent = lastClock = clock;
      if (st === 'paused' || st === 'resuming') {
        stopLine.classList.remove('on');
        return;
      }
      if (st === 'listening') {
        const t = jam.listenSeconds;
        orb.progress = heardOnset ? Math.min(0.97, t / 6) : 0;
        orb.draw();
        const waited = (performance.now() - listenShownAt) / 1000;
        if (!heardOnset && waited > 6) {
          setHint(maxLevel < 0.003 ? "Can't hear anything yet. Is the microphone on and close to you?" : 'Keep a steady pace: a few chords or a simple tune will do.');
        } else if (heardOnset && t > MAX_LISTEN_SEC - 1 && lastEstimate === 0) {
          setHint('Having trouble? Tap the beat instead.');
        }
        return;
      }
      for (const step of jam.takeHeardSteps()) {
        groove.step(step);
        if (step.step % step.stepsPerBeat === 0) {
          dots.setBeats(step.beatsPerBar);
          dots.light(step.beat);
        }
        if (step.bar >= 0 && !enteredBar) {
          enteredBar = true;
          baseHint = lastInfo?.practice
            ? 'Practice: each strum shows on the needle, early or late. Stop for your score.'
            : jam.machine
            ? 'Drum machine: the tempo stays put. Listen again to follow your playing.'
            : s.energy === 'auto'
              ? 'Dig in for more groove, ease off to calm it.'
              : '';
        }
        if (step.ending && !jam.ringingOut && jam.finaleBars === null) baseHint = 'Wrapping up…';
      }
      groove.draw();
      drawMic();
      // The red line: the drums are about to stop.
      const line = jam.stopLine();
      const now = jam.engine.heardTime();
      if (jam.ringingOut) {
        stopLine.classList.remove('on');
        setHint('The end. Saving your jam…');
      } else if (line && line.to > now - 0.05) {
        const frac = clamp((line.to - now) / Math.max(0.1, line.to - line.from), 0, 1);
        stopLine.classList.add('on');
        stopLine.classList.toggle('finale', line.kind === 'end');
        stopBar.style.transform = `scaleX(${frac.toFixed(4)})`;
        setHint(line.kind === 'end' ? 'Big finish coming…' : 'Play on, or the drums stop when the red line runs out.');
      } else {
        stopLine.classList.remove('on');
        setHint(baseHint);
      }
    };
    raf = requestAnimationFrame(frame);
  }

  // ---------- Review ----------
  let urls: string[] = [];
  const TRACK_NAMES: Record<RecordedTrack['id'], string> = { mix: 'Full mix', guitar: 'Your playing', drums: 'Drums & percussion' };
  const fmtTime = (sec: number) => {
    const t = Math.round(sec);
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
  };
  const fmtSize = (bytes: number) => (bytes > 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`);
  let files: File[] = [];

  /** The recording as made, and the part of it to keep (seconds). */
  let fullTracks: RecordedTrack[] = [];
  let fullDur = 0;
  let keep = { from: 0, to: 0 };

  // Practice: the needle on the jam screen (each strum, and where they lean lately) ...
  const tmDot = $('#tm-dot');
  const tmLean = $('#tm-lean');
  let lean = 0;
  let strums = 0;
  /** Where an offset sits on the needle's track: ±60 ms reach the ends. */
  const at = (off: number) => `${(50 + 50 * Math.max(-1, Math.min(1, off / 0.06))).toFixed(1)}%`;
  const tone = (off: number) => (Math.abs(off) <= 0.015 ? 'on' : Math.abs(off) <= 0.035 ? 'near' : 'off');
  jam.onTiming = (off) => {
    lean = strums++ ? 0.75 * lean + 0.25 * off : off;
    tmDot.style.left = at(off);
    tmDot.dataset.tone = tone(off);
    tmDot.classList.remove('hit');
    void tmDot.offsetWidth;
    tmDot.classList.add('hit');
    tmLean.style.left = at(lean);
    tmLean.dataset.tone = tone(lean);
    tmLean.hidden = false;
  };
  const resetNeedle = () => {
    strums = 0;
    lean = 0;
    tmLean.hidden = true;
    tmDot.classList.remove('hit');
  };
  $('#btn-practice').addEventListener('click', resetNeedle);

  // ... and the score on the review screen.
  function showPractice() {
    const card = $('#practice-result');
    const r = jam.practiceResult();
    card.hidden = !r;
    if (!r) return;
    const ms = (x: number) => Math.round(Math.abs(x) * 1000);
    const enough = r.strums >= MIN_STRUMS;
    $('#pr-on').textContent = enough ? `${Math.round(r.onBeat * 100)}%` : '–';
    $('#pr-lean').textContent = !enough ? '–' : ms(r.lean) < 5 ? 'On it' : `${ms(r.lean)} ms`;
    $('#pr-lean-label').textContent = !enough || ms(r.lean) < 5 ? 'no rush, no drag' : r.lean < 0 ? 'ahead: rushing' : 'behind: dragging';
    $('#pr-spread').textContent = enough ? `±${ms(r.spread)} ms` : '–';
    $('#pr-note').textContent = !enough
      ? `Only ${r.strums} strum${r.strums === 1 ? '' : 's'} heard: play a little longer to get a score.`
      : r.onBeat >= 0.8 && r.spread <= 0.015
        ? 'Rock solid. Try a faster tempo.'
        : r.lean <= -0.01
          ? 'You tend to rush. Relax into the beat and let the drums lead.'
          : r.lean >= 0.01
            ? 'You tend to lag. Lean in a little and feel the beat coming.'
            : 'You are centred, but the strums wander. Try a slower tempo until they settle.';
    // Bar by bar: up for ahead, down for behind, ±60 ms full height.
    const chart = $('#pr-chart');
    const n = Math.max(1, r.bars.length);
    const w = 300 / n;
    chart.innerHTML =
      '<line x1="0" y1="40" x2="300" y2="40" />' +
      r.bars
        .map((b, i) => {
          const h = Math.max(1, Math.min(1, Math.abs(b.off) / 0.06) * 36);
          const y = b.off < 0 ? 40 - h : 40;
          return `<rect x="${(i * w + w * 0.15).toFixed(1)}" y="${y.toFixed(1)}" width="${(w * 0.7).toFixed(1)}" height="${h.toFixed(1)}" data-tone="${tone(b.off)}"><title>Bar ${i + 1}: ${ms(b.off)} ms ${b.off < 0 ? 'ahead' : 'behind'}</title></rect>`;
        })
        .join('');
  }

  function showReview() {
    showPractice();
    fullTracks = jam.recording?.tracks ?? [];
    fullDur = fullTracks.length ? Math.max(...fullTracks.map((t) => t.duration)) : 0;
    keep = { from: 0, to: fullDur };
    showGrooveSave();
    setupTrim();
    renderTracks(fullTracks);
  }

  /** The players and downloads, for the whole recording or the part kept. */
  function renderTracks(tracks: RecordedTrack[]) {
    for (const a of $$<HTMLAudioElement>('#tracks audio')) a.pause();
    urls.forEach((u) => URL.revokeObjectURL(u));
    urls = [];
    files = [];
    const rec = jam.recording;
    const list = $('#tracks');
    list.replaceChildren();
    const dl = $<HTMLButtonElement>('#btn-download');
    const share = $<HTMLButtonElement>('#btn-share');
    const meta = $('#review-meta');
    if (!rec || !tracks.length) {
      meta.textContent = '';
      const p = document.createElement('p');
      p.className = 'card empty';
      p.textContent = 'Nothing was recorded. Play something before you stop.';
      list.append(p);
      dl.hidden = true;
      share.hidden = true;
      return;
    }
    const d = rec.at;
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    const dur = Math.max(...tracks.map((t) => t.duration));
    meta.textContent = `${fmtTime(dur)} · ${rec.format.toUpperCase()} · ${rec.mode === 'mix' ? 'one mix' : 'separate tracks'}${rec.full ? ' · hit the length limit' : ''}${tracks === fullTracks ? '' : ' · trimmed'}`;
    for (const t of tracks) {
      const name = `strummer-drummer-${stamp}${t.id === 'mix' ? '' : `-${t.id === 'guitar' ? 'you' : t.id}`}.${t.ext}`;
      const file = new File([t.data as BlobPart], name, { type: t.mime });
      files.push(file);
      const url = URL.createObjectURL(file);
      urls.push(url);
      const card = document.createElement('div');
      card.className = 'card track';
      card.innerHTML = `
        <div class="track-head"><b>${TRACK_NAMES[t.id]}</b><span>${fmtTime(t.duration)} · ${fmtSize(t.data.byteLength)}</span></div>
        <audio controls preload="metadata"></audio>
        <div class="track-foot"><a download><svg aria-hidden="true"><use href="#i-download" /></svg>${name}</a></div>`;
      card.querySelector('audio')!.src = url;
      const a = card.querySelector('a')!;
      a.href = url;
      a.download = name;
      list.append(card);
    }
    dl.hidden = false;
    dl.querySelector('span')!.textContent = files.length > 1 ? `Download ${files.length} files` : 'Download';
    share.hidden = !(navigator.canShare && navigator.canShare({ files }));
  }

  $('#btn-download').addEventListener('click', async () => {
    for (let i = 0; i < files.length; i++) {
      const a = document.createElement('a');
      a.href = urls[i];
      a.download = files[i].name;
      document.body.append(a);
      a.click();
      a.remove();
      if (i < files.length - 1) await new Promise((r) => setTimeout(r, 600));
    }
  });
  $('#btn-share').addEventListener('click', async () => {
    try {
      await navigator.share({ files, title: 'My jam', text: 'Recorded with Strummer Drummer' });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') toast('Sharing did not work here. Use Download instead.', true);
    }
  });
  $('#btn-new').addEventListener('click', () => {
    for (const a of $$<HTMLAudioElement>('#tracks audio')) a.pause();
    jam.reset();
  });

  // ---------- Drum machine and favourites ----------
  const favsEl = $('#favs');
  const favName = (f: Favourite) => `${STYLES[f.style].name} · ${INSTRUMENT_NAMES[f.instrument]} · ${f.bpm} BPM`;
  const sameFav = (a: Favourite, b: Favourite) => a.style === b.style && a.instrument === b.instrument && a.bpm === b.bpm;
  $('#btn-machine').addEventListener('click', () => void jam.startMachine(s.machineBpm));
  $('#btn-practice').addEventListener('click', () => void jam.startMachine(s.machineBpm, true));
  let favsShown = '';
  refreshers.push(() => {
    const sig = JSON.stringify([s.machineBpm, s.favourites]);
    if (sig === favsShown) return;
    favsShown = sig;
    $('#machine-bpm').textContent = String(s.machineBpm);
    $('#practice-bpm').textContent = String(s.machineBpm);
    favsEl.replaceChildren();
    favsEl.hidden = !s.favourites.length;
    s.favourites.forEach((f, i) => {
      const chip = document.createElement('span');
      chip.className = 'fav';
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'fav-go';
      go.title = 'Start the drum machine with this groove';
      go.innerHTML = '<svg aria-hidden="true"><use href="#i-star" /></svg>';
      go.append(favName(f));
      go.addEventListener('click', () => {
        s.style = f.style;
        s.instrument = f.instrument;
        s.energy = f.energy;
        jam.save();
        refreshAll();
        void jam.startMachine(f.bpm);
      });
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'fav-x';
      x.textContent = '×';
      x.title = 'Remove';
      x.setAttribute('aria-label', `Remove ${favName(f)}`);
      x.addEventListener('click', () => {
        s.favourites.splice(i, 1);
        jam.save();
        refreshAll();
      });
      chip.append(go, x);
      favsEl.append(chip);
    });
  });

  // Save as favourite, after a jam.
  const grooveSave = $('#groove-save');
  const favBtn = $<HTMLButtonElement>('#btn-fav');
  let reviewFav: Favourite | null = null;
  function showGrooveSave() {
    const info = grooveInfo;
    reviewFav = info ? { style: info.style, instrument: info.instrument, bpm: Math.round(info.bpm), energy: s.energy } : null;
    grooveSave.hidden = !reviewFav;
    if (!reviewFav) return;
    const f = reviewFav;
    $('#groove-name').textContent = favName(f);
    const saved = s.favourites.some((o) => sameFav(o, f));
    favBtn.disabled = saved;
    favBtn.classList.toggle('saved', saved);
    favBtn.querySelector('span')!.textContent = saved ? 'Saved as favourite' : 'Save as favourite';
  }
  favBtn.addEventListener('click', () => {
    const f = reviewFav;
    if (!f) return;
    s.favourites = [f, ...s.favourites.filter((o) => !sameFav(o, f))].slice(0, MAX_FAVOURITES);
    jam.save();
    showGrooveSave();
    refreshAll();
    toast('Saved. It is on the start screen now.');
  });

  // ---------- Trim ----------
  const trimCard = $('#trim');
  const trimStart = $<HTMLInputElement>('#trim-start');
  const trimEnd = $<HTMLInputElement>('#trim-end');
  const trimRange = $<HTMLOutputElement>('#trim-range');
  const trimReset = $<HTMLButtonElement>('#btn-trim-reset');
  const trimCanvas = $<HTMLCanvasElement>('#trim-canvas');
  const shadeL = $('#trim-shade-l');
  const shadeR = $('#trim-shade-r');
  /** The handles' width: the waveform runs between their centres at either end. */
  const THUMB = 22;
  let wave: Float32Array | null = null;
  const fraction = (inp: HTMLInputElement) => Number(inp.value) / 1000;

  function setupTrim() {
    trimCard.hidden = fullDur < 2;
    trimStart.value = '0';
    trimEnd.value = '1000';
    wave = null;
    showKeep();
    drawWave();
    const tracks = fullTracks;
    if (trimCard.hidden) return;
    void wavePeaks(tracks).then((p) => {
      if (tracks !== fullTracks) return;
      wave = p;
      drawWave();
    });
  }

  /** The loudest moments across the recording's tracks, for the waveform. */
  async function wavePeaks(tracks: RecordedTrack[]): Promise<Float32Array | null> {
    try {
      const ctx = new OfflineAudioContext(1, 1, 44100);
      let out: Float32Array | null = null;
      for (const t of tracks) {
        const buf = await ctx.decodeAudioData(t.data.slice().buffer as ArrayBuffer);
        const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
        const p = peaks(chans, 480);
        if (!out) out = p;
        else for (let i = 0; i < p.length; i++) out[i] = Math.max(out[i], p[i]);
      }
      return out;
    } catch {
      return null;
    }
  }

  function drawWave() {
    const w = trimCanvas.clientWidth;
    const h = trimCanvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    trimCanvas.width = Math.round(w * dpr);
    trimCanvas.height = Math.round(h * dpr);
    const g = trimCanvas.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = 'rgba(255, 179, 71, 0.8)';
    const x0 = THUMB / 2;
    const span = w - THUMB;
    const mid = h / 2;
    if (!wave) {
      g.fillRect(x0, mid - 0.5, span, 1);
      return;
    }
    const n = wave.length;
    for (let i = 0; i < n; i++) {
      // A square root lifts the quiet parts, so a soft intro still shows.
      const a = Math.max(0.5, Math.sqrt(wave[i]) * (mid - 3));
      g.fillRect(x0 + (i * span) / n, mid - a, Math.max(1, span / n - 0.6), 2 * a);
    }
  }
  new ResizeObserver(() => drawWave()).observe(trimCanvas);

  function showKeep() {
    const a = fraction(trimStart);
    const b = fraction(trimEnd);
    shadeL.style.width = `calc(${THUMB / 2}px + (100% - ${THUMB}px) * ${a})`;
    shadeR.style.width = `calc(${THUMB / 2}px + (100% - ${THUMB}px) * ${1 - b})`;
    trimRange.textContent = `${fmtTime(a * fullDur)} – ${fmtTime(b * fullDur)}`;
    trimReset.hidden = a === 0 && b === 1;
  }

  function trimmedTracks(): RecordedTrack[] {
    if (keep.from <= 0.005 && keep.to >= fullDur - 0.005) return fullTracks;
    return fullTracks.map((t) => ({
      ...t,
      data: t.ext === 'mp3' ? trimMp3(t.data, keep.from, keep.to) : trimWav(t.data, keep.from, keep.to),
      duration: Math.max(0, Math.min(t.duration, keep.to) - keep.from),
    }));
  }

  function applyTrim() {
    keep = { from: fraction(trimStart) * fullDur, to: fraction(trimEnd) * fullDur };
    renderTracks(trimmedTracks());
  }

  for (const inp of [trimStart, trimEnd]) {
    inp.addEventListener('input', () => {
      // The ends can't cross: keep at least a second.
      const gap = Math.min(1000, Math.ceil(1000 / Math.max(fullDur, 1)));
      let a = Number(trimStart.value);
      let b = Number(trimEnd.value);
      if (b - a < gap) {
        if (inp === trimStart) a = Math.max(0, b - gap);
        else b = Math.min(1000, a + gap);
        trimStart.value = String(a);
        trimEnd.value = String(b);
      }
      showKeep();
    });
    inp.addEventListener('change', applyTrim);
  }
  trimReset.addEventListener('click', () => {
    trimStart.value = '0';
    trimEnd.value = '1000';
    showKeep();
    applyTrim();
  });
  $('#btn-trim-play').addEventListener('click', () => {
    for (const a of $$<HTMLAudioElement>('#tracks audio')) {
      a.currentTime = 0;
      void a.play();
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (live() || (jam.state === 'review' && files.length)) {
      e.preventDefault();
    }
  });

  refreshAll();
  show('home');
}
