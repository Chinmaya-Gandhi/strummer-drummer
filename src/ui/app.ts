import { JamController, type JamInfo, type JamState } from '../app/controller';
import { MicError } from '../audio/engine';
import type { RecordedTrack } from '../audio/mixdown';
import { INSTRUMENT_NAMES, STYLES, STYLE_ORDER } from '../music/styles';
import type { Intensity, StyleId } from '../music/types';
import { MAX_LISTEN_SEC } from '../dsp/analyzer';
import type { Settings } from '../settings';
import { BeatDots, GrooveView, Orb } from './visuals';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const $$ = <T extends HTMLElement = HTMLElement>(sel: string) => [...document.querySelectorAll<T>(sel)];
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

type Opt<T> = { value: T; label: string; title?: string };

const ENERGY_NAMES: Record<Intensity, string> = { 1: 'soft', 2: 'medium', 3: 'full' };

/** Styles in the order people most likely want them: everyday grooves first. */
const LIKELY: StyleId[] = ['pop', 'rock', 'ballad', 'folk', 'country', 'shuffle', 'waltz', 'reggae', 'funk', 'lofi', 'sixeight', 'disco'];
const CHIP_ORDER: StyleId[] = [...LIKELY.filter((id) => STYLE_ORDER.includes(id)), ...STYLE_ORDER.filter((id) => !LIKELY.includes(id))];

const MIC_HELP: Record<string, string> = {
  denied: 'Microphone blocked. Allow it from the icon in the address bar, then tap Start again.',
  notfound: 'No microphone found. Plug one in, or use a phone or laptop with a built-in mic.',
  busy: 'The microphone is in use by another app. Close that app and try again.',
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
  const keepsMenu = (t: EventTarget | null) => t instanceof Element && !!t.closest('input, textarea, a, audio');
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
  // Style rows scroll sideways: with a mouse wheel too, and the chosen one in view.
  for (const row of $$('.chips.scroll')) {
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
      { value: '2', label: 'Medium' },
      { value: '3', label: 'Full' },
    ],
    () => String(s.energy),
    (v) => {
      s.energy = v === 'auto' ? 'auto' : (Number(v) as Intensity);
      jam.applySettings();
    },
  );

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
  for (const d of [dialog, help]) {
    d.addEventListener('click', (e) => {
      if (e.target === d) d.close();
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

  jam.onState = (st: JamState) => {
    document.body.dataset.state = st;
    startBtn.removeAttribute('aria-busy');
    if (st !== 'paused' && st !== 'resuming') overlay.hidden = true;
    switch (st) {
      case 'idle':
        show('home');
        break;
      case 'starting':
        startBtn.setAttribute('aria-busy', 'true');
        startBtn.querySelector('.start-label')!.textContent = 'Starting…';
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
    if (st !== 'starting') startBtn.querySelector('.start-label')!.textContent = 'Start jamming';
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
    const changedBeats = lastInfo?.beatsPerBar !== info.beatsPerBar;
    lastInfo = info;
    bpmOut.textContent = String(Math.round(info.bpm));
    const st = STYLES[info.style];
    nowPlaying.innerHTML = `<b>${st.name}</b> · ${INSTRUMENT_NAMES[info.instrument]} · ${info.beatsPerBar}/4 · ${ENERGY_NAMES[info.intensity]}`;
    if (changedBeats) dots.setBeats(info.beatsPerBar);
    refreshAll();
  };
  jam.onFinale = (bars) => {
    refreshDock();
    if (bars) toast(`Big finish in ${bars} bar${bars > 1 ? 's' : ''}. Tap it again to carry on.`, false, 2600);
  };
  jam.onMessage = (text) => toast(text, false, 4200);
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
    if (e.target instanceof HTMLInputElement || dialog.open || help.open || e.repeat) return;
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
    else if ((e.key === '1' || e.key === '2' || e.key === '4') && jam.state === 'playing') jam.endIn(Number(e.key));
  });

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
          baseHint = s.energy === 'auto' ? 'Dig in for a bigger groove, play softly to calm it down.' : '';
        }
        if (step.ending && !jam.ringingOut && jam.finaleBars === null) baseHint = 'Wrapping up…';
      }
      groove.draw();
      // The red line: the drums are about to stop.
      const line = jam.stopLine();
      const now = jam.engine.heardTime();
      if (jam.ringingOut) {
        stopLine.classList.remove('on');
        setHint('The end. Saving your jam…');
      } else if (line && line.to > now - 0.05) {
        const frac = clamp((line.to - now) / Math.max(0.1, line.to - line.from), 0, 1);
        stopLine.classList.add('on');
        stopLine.classList.toggle('end', line.kind === 'end');
        stopBar.style.transform = `scaleX(${frac.toFixed(4)})`;
        setHint(line.kind === 'end' ? 'Big finish coming…' : 'Quiet… the drums stop when the red line runs out. Play on to keep going.');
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
  const fmtTime = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
  const fmtSize = (bytes: number) => (bytes > 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`);
  let files: File[] = [];

  function showReview() {
    urls.forEach((u) => URL.revokeObjectURL(u));
    urls = [];
    files = [];
    const rec = jam.recording;
    const list = $('#tracks');
    list.replaceChildren();
    const dl = $<HTMLButtonElement>('#btn-download');
    const share = $<HTMLButtonElement>('#btn-share');
    const meta = $('#review-meta');
    if (!rec || !rec.tracks.length) {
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
    const dur = Math.max(...rec.tracks.map((t) => t.duration));
    meta.textContent = `${fmtTime(dur)} · ${rec.format.toUpperCase()} · ${rec.mode === 'mix' ? 'one mix' : 'separate tracks'}${rec.full ? ' · hit the length limit' : ''}`;
    for (const t of rec.tracks) {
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

  window.addEventListener('beforeunload', (e) => {
    if (live() || (jam.state === 'review' && files.length)) {
      e.preventDefault();
    }
  });

  refreshAll();
  show('home');
}
