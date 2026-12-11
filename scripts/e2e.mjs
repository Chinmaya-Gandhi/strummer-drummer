// End-to-end check in a real browser (Edge or Chrome) with a fake microphone.
// Three jams:
//  1. A strummed guitar, MP3 mix, phone screen: calls off one count-in, then
//     checks the layout, holds + to change the tempo, pauses and resumes,
//     and ends with "End in 2 bars".
//  2. The same guitar, WAV stems, laptop screen: starts and calls off an
//     ending, stops, and checks the drum track's timing against the guitar.
//  3. A hummed tune that stops after a while, phone screen: the drums find
//     its tempo, then show the red line and end the song when it stops.
//  4. The home screen's extras, phone screen: the labelled icons, the styles in
//     groups, the demo, the support sheet, the settings' links, a saved
//     favourite started as a drum machine, and the drum machine with the
//     microphone blocked.
//  5. Strums that stop, phone screen, with the app's own sound played back into
//     the microphone 140 ms late and louder than the guitar (?echo=140,6, as
//     from a phone's speaker): it finds its echo, ends the song when the
//     strumming stops all the same, and leaves the drums out of your track.
//  6. Practice my timing, phone screen: the drums at the guitar's tempo, the
//     needle moving with the strums, and the score when it stops.
// The first also checks the mic bar and Chorus while playing, then trims the
// recording, undoes that, and saves the groove as a favourite.
//
//   node scripts/e2e.mjs [url]     (default: the live site)
//   E2E_ONLY=hum node scripts/e2e.mjs [url]     (just one of phone, laptop, hum, extras, echo, practice)
//   E2E_DEBUG=1 node scripts/e2e.mjs [url]       (prints the app's timing log: locks, the first "1", tempo corrections)
import { chromium } from 'playwright-core';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PATTERNS, renderStrums } from './lib/guitar.mjs';
import { renderMelody } from './lib/melody.mjs';
import { readWav, writeWav16 } from './lib/wav.mjs';

const DEBUG = !!process.env.E2E_DEBUG;
const base = process.argv[2] ?? 'https://chinmaya-gandhi.github.io/strummer-drummer/';
const url = DEBUG ? base + (base.includes('?') ? '&' : '?') + 'debug' : base;
const out = resolve('test-output/e2e');
mkdirSync(out, { recursive: true });
const BPM = 112;
const HUM_BPM = 96;

// The microphone starts as the count-in does: the player comes in about half a second after its last beep.
const guitar = renderStrums({ bpm: BPM, bars: 40, pattern: PATTERNS.folk, sampleRate: 48000, startDelay: 3.7, level: 0.3, seed: 3 });
const guitarWav = resolve(out, 'fake-mic-guitar.wav');
writeFileSync(guitarWav, writeWav16([guitar.audio], guitar.sampleRate));

// Ten bars of humming, then silence.
const hum = renderMelody({ voice: 'hum', tune: 'steady', bpm: HUM_BPM, bars: 10, sampleRate: 48000, startDelay: 3.7, seed: 2 });
const HUM_END = 3.7 + (10 * 4 * 60) / HUM_BPM;
const humAudio = new Float32Array(hum.audio.length + 16 * 48000);
humAudio.set(hum.audio);
const humWav = resolve(out, 'fake-mic-hum.wav');
writeFileSync(humWav, writeWav16([humAudio], 48000));

// Strums that stop after 12 bars, a hand on the strings, then quiet.
const ECHO_BARS = 12;
const ECHO_END = 3.7 + (ECHO_BARS * 4 * 60) / BPM;
const echoGtr = renderStrums({ bpm: BPM, bars: ECHO_BARS, pattern: PATTERNS.folk, sampleRate: 48000, startDelay: 3.7, level: 0.3, seed: 5 });
const echoAudio = new Float32Array(Math.round((ECHO_END + 30) * 48000));
echoAudio.set(echoGtr.audio.subarray(0, echoAudio.length));
for (let i = Math.round(ECHO_END * 48000), k = 0; i < echoAudio.length; i++, k++) echoAudio[i] *= Math.max(0, 1 - k / 12000);
const echoWav = resolve(out, 'fake-mic-echo.wav');
writeFileSync(echoWav, writeWav16([echoAudio], 48000));

async function launch(wav) {
  const args = [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${wav}`,
    '--autoplay-policy=no-user-gesture-required',
  ];
  for (const channel of ['msedge', 'chrome']) {
    try {
      return await chromium.launch({ channel, args });
    } catch {
      /* next */
    }
  }
  throw new Error('Needs Microsoft Edge or Google Chrome installed.');
}

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? '  ok ' : '  FAIL'} ${what}`);
  if (!ok) failures.push(what);
};
const waitFor = (page, sel, timeout) => page.waitForSelector(sel, { timeout }).then(() => true, () => false);

/** Opens the app and starts a jam: through the count-in, to the lock. */
async function begin(browser, { name, viewport, settings, cancelFirst = false, expectBpm, bpmTol = 1.5, query = '' }) {
  console.log(`\n== ${name} (${viewport.width}x${viewport.height}, ${settings.format ?? 'mp3'} ${settings.tracks ?? 'mix'})`);
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  const logs = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
    else if (m.text().startsWith('[sd]')) {
      logs.push(m.text());
      if (DEBUG) console.log('       ' + m.text());
    }
  });
  await page.addInitScript((s) => localStorage.setItem('strummer-drummer:settings:v1', JSON.stringify(s)), settings);
  await page.goto(query ? url + (url.includes('?') ? '&' : '?') + query : url, { waitUntil: 'networkidle' });
  await page.screenshot({ path: `${out}/${name}-1-home.png`, fullPage: true });
  const homeWide = await page.evaluate(() => document.scrollingElement.scrollWidth - innerWidth);
  check(homeWide <= 1, `the home screen is no wider than the screen (${homeWide} px over)`);

  if (cancelFirst) {
    await page.click('#btn-start');
    await page.waitForSelector('body[data-state="countdown"]', { timeout: 20000 });
    await page.waitForTimeout(800);
    check((await page.textContent('#btn-stop')).includes('Cancel'), 'the stop button reads Cancel during the count-in');
    await page.click('#btn-stop');
    check(await waitFor(page, 'body[data-state="idle"]', 3000), 'calling off the count-in goes back home');
    await page.waitForTimeout(500);
  }

  // Note what the orb shows: 3, 2, 1, then "Go!".
  await page.evaluate(() => {
    const el = document.querySelector('#listen-title');
    window.__titles = [];
    new MutationObserver(() => window.__titles.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
  });
  const t0 = Date.now();
  await page.click('#btn-start');
  await page.waitForSelector('body[data-state="countdown"]', { timeout: 20000 });
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${out}/${name}-2-countdown.png` });
  await page.waitForSelector('body[data-state="listening"]', { timeout: 10000 });
  const countSec = (Date.now() - t0) / 1000;
  const tListen = Date.now();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/${name}-3-go.png` });
  const titles = await page.evaluate(() => window.__titles);
  const order = ['3', '2', '1', 'Go!'].map((t) => titles.indexOf(t));
  check(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])), `counted in: ${titles.slice(0, 6).join(' ')}`);
  check(countSec > 2.9 && countSec < 6, `count-in took ${countSec.toFixed(1)} s from Start`);
  await page.waitForTimeout(1800);
  await page.screenshot({ path: `${out}/${name}-4-listening.png` });
  await page.waitForSelector('body[data-state="playing"]', { timeout: 20000 });
  const lockSec = (Date.now() - tListen) / 1000;
  const bpm = Number(await page.textContent('#bpm'));
  const now = await page.textContent('#now-playing');
  check(Math.abs(bpm - expectBpm) <= bpmTol, `tempo ${bpm} BPM (expected ${expectBpm} ± ${bpmTol})`);
  check(lockSec < 9, `locked ${lockSec.toFixed(1)} s after the count-in`);
  console.log(`       playing: ${now}`);
  return { ctx, page, errors, t0, logs };
}

/** The recordings on the review screen: their names, bytes, and how long each plays. */
async function collect(page) {
  const files = await page.evaluate(async () => {
    const links = [...document.querySelectorAll('#tracks a[download]')];
    return Promise.all(
      links.map(async (a) => {
        const u8 = new Uint8Array(await (await fetch(a.href)).arrayBuffer());
        let s = '';
        for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
        return { name: a.download, b64: btoa(s) };
      }),
    );
  });
  const durations = await page.$$eval('#tracks audio', (els) =>
    Promise.all(
      els.map(
        (a) =>
          new Promise((r) => {
            if (a.readyState >= 1 && Number.isFinite(a.duration)) r(a.duration);
            else a.addEventListener('loadedmetadata', () => r(a.duration), { once: true });
            setTimeout(() => r(NaN), 5000);
          }),
      ),
    ),
  );
  return { files: files.map((f) => ({ name: f.name, bytes: Buffer.from(f.b64, 'base64') })), durations };
}

/** Waits for the review screen and collects the recordings; `then` gets the page before it closes. */
async function review(name, { ctx, page, errors, t0 }, then) {
  await page.waitForSelector('body[data-state="review"]', { timeout: 30000 });
  const savedSec = (Date.now() - t0) / 1000;
  await page.waitForTimeout(1000);
  await page.screenshot({ path: `${out}/${name}-9-review.png`, fullPage: true });
  const r = await collect(page);
  for (const f of r.files) writeFileSync(`${out}/${f.name}`, f.bytes);
  if (then) await then(page, r);
  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
  await ctx.close();
  return { ...r, jamSec: savedSec };
}

/** Trims the recording to its middle half and back, then saves the groove and finds it on the home screen. */
async function trimAndSave(name, page, full) {
  await page.waitForTimeout(500);
  const inked = await page.$eval('#trim-canvas', (c) => {
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
    return n / (c.width * c.height);
  });
  check(inked > 0.05, `the waveform is drawn (${(inked * 100).toFixed(0)}% inked)`);
  const set = (sel, v) =>
    page.$eval(
      sel,
      (el, v) => {
        el.value = String(v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      },
      v,
    );
  await set('#trim-start', 250);
  await set('#trim-end', 750);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}/${name}-10-trimmed.png`, fullPage: true });
  const t = await collect(page);
  const meta = await page.textContent('#review-meta');
  const ratio = (t.files[0]?.bytes.length ?? 0) / full.files[0].bytes.length;
  check(meta.includes('trimmed'), `the review says it is trimmed (${meta})`);
  check(ratio > 0.42 && ratio < 0.58, `the trimmed file is half the size (${(ratio * 100).toFixed(0)}%)`);
  check(Math.abs(t.durations[0] - full.durations[0] / 2) < 0.6, `and plays half as long (${t.durations[0]?.toFixed(1)} of ${full.durations[0]?.toFixed(1)} s)`);
  if (t.files[0]) writeFileSync(`${out}/trimmed-${t.files[0].name}`, t.files[0].bytes);
  await page.click('#btn-trim-reset');
  await page.waitForTimeout(400);
  const back = await collect(page);
  check(back.files[0]?.bytes.length === full.files[0].bytes.length, 'Undo brings the whole recording back');
  // Save the groove: it waits on the home screen.
  check(await page.isVisible('#btn-fav'), 'the review offers Save as favourite');
  await page.click('#btn-fav');
  check(await page.$eval('#btn-fav', (b) => b.disabled && b.classList.contains('saved')), 'it is saved as a favourite');
  await page.click('#btn-new');
  check(await waitFor(page, '#favs .fav-go', 3000), 'the favourite is on the home screen');
  console.log(`       favourite: ${(await page.textContent('#favs .fav-go'))?.trim()}`);
}

/** Holds a button down with the mouse for `ms`. */
async function hold(page, sel, ms) {
  const box = await (await page.$(sel)).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(ms);
  await page.mouse.up();
}

const bpmNow = async (page) => Number(await page.textContent('#bpm'));

/** How the jam screen uses its room: hidden controls, the drum grid's height, hidden styles. */
const roomOf = (page) =>
  page.evaluate(() => {
    const ctl = document.querySelector('#screen-jam .controls');
    const ch = document.querySelector('#screen-jam .chips');
    return {
      ctlOver: ctl.scrollHeight - ctl.clientHeight,
      padH: Math.round(document.querySelector('#groove-pad').getBoundingClientRect().height),
      chipsOver: ch.scrollWidth - ch.clientWidth,
    };
  });


/** Jam 1: layout, holding +/−, pause and resume, and the End button's big finish. */
async function phoneJam(browser) {
  const name = 'phone-mp3';
  const j = await begin(browser, { name, viewport: { width: 390, height: 844 }, settings: {}, cancelFirst: true, expectBpm: BPM });
  const { page } = j;
  await page.waitForTimeout(6000);
  await page.screenshot({ path: `${out}/${name}-5-playing.png` });

  // One screen: nothing to scroll, the dock in view, no selecting text.
  const lay = await page.evaluate(() => {
    const se = document.scrollingElement;
    const dock = document.querySelector('#dock').getBoundingClientRect();
    const cs = getComputedStyle(document.body);
    return { sh: se.scrollHeight, h: innerHeight, sw: se.scrollWidth, w: innerWidth, dock: dock.bottom, sel: cs.userSelect || cs.webkitUserSelect };
  });
  check(lay.sh <= lay.h + 1, `the jam fits the screen (${lay.sh} px tall, screen ${lay.h})`);
  check(lay.sw <= lay.w + 1, `nothing is wider than the screen (${lay.sw} px, screen ${lay.w})`);
  check(lay.dock <= lay.h + 1, 'Pause, Stop and End are on screen');
  check(lay.sel === 'none', 'text cannot be selected');
  const chips = await page.$eval('#screen-jam .chips', (el) => ({ sw: el.scrollWidth, cw: el.clientWidth, ox: getComputedStyle(el).overflowX }));
  check(chips.sw > chips.cw && chips.ox === 'auto', `the styles scroll sideways (${chips.sw} px in ${chips.cw})`);
  const room = await roomOf(page);
  check(room.ctlOver <= 1, `the controls fit without scrolling (${room.ctlOver} px over)`);
  check(room.padH >= 80, `the drum grid has room (${room.padH} px tall)`);

  // The mic bar moves with the guitar, and marks where quiet starts.
  const levels = [];
  for (let i = 0; i < 8; i++) {
    levels.push(await page.$eval('#mic-fill', (el) => Number(/scaleX\(([\d.]+)\)/.exec(el.style.transform)?.[1] ?? -1)));
    await page.waitForTimeout(150);
  }
  check(Math.max(...levels) > 0.3 && new Set(levels).size > 2, `the mic bar moves (${levels.map((v) => v.toFixed(2)).join(' ')})`);
  check(await page.isVisible('#mic-quiet'), 'the mic bar marks where quiet starts');
  // Chorus: on, then back to the verse.
  await page.click('#btn-chorus');
  check((await page.getAttribute('#btn-chorus', 'aria-pressed')) === 'true', 'Chorus is on');
  check(await waitFor(page, '#now-playing:has-text("chorus")', 3000), 'the now-playing line says chorus');
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${out}/${name}-5b-chorus.png` });
  await page.click('#btn-chorus');
  check((await page.getAttribute('#btn-chorus', 'aria-pressed')) === 'false', 'and back to the verse');

  // Hold +: one BPM at a time, then in tens.
  const before = await bpmNow(page);
  await hold(page, '[data-tempo="+1"]', 2200);
  const up = await bpmNow(page);
  check(up >= before + 20 && up % 10 === 0, `holding + went from ${before} to ${up} BPM`);
  await hold(page, '[data-tempo="-1"]', 2200);
  const down = await bpmNow(page);
  check(down <= up - 20 && down % 10 === 0, `holding − went from ${up} to ${down} BPM`);
  for (let i = 0; i < 60 && (await bpmNow(page)) !== before; i++) {
    await page.click((await bpmNow(page)) < before ? '[data-tempo="+1"]' : '[data-tempo="-1"]');
  }
  check((await bpmNow(page)) === before, `clicks bring it back to ${before} BPM`);
  await page.click('[data-control="instrument"] button[data-value="bongos"] >> nth=-1');
  await page.waitForTimeout(3000);

  // Pause: the drums and the recording stop; the clock holds.
  await page.click('#btn-pause');
  check(await waitFor(page, 'body[data-state="paused"]', 3000), 'Pause pauses');
  const rec1 = await page.textContent('#rec-time');
  await page.waitForTimeout(2500);
  const rec2 = await page.textContent('#rec-time');
  check(rec1 === rec2, `the recording clock holds while paused (${rec1})`);
  check((await page.textContent('#btn-pause')).includes('Resume'), 'Pause turns into Resume');
  check((await page.textContent('#rec-label')) === 'PAUSED', 'REC reads PAUSED');
  await page.screenshot({ path: `${out}/${name}-6-paused.png` });

  // Resume: a bar of clicks counted 4 3 2 1, then the drums on "1".
  await page.evaluate(() => {
    const el = document.querySelector('#overlay-title');
    window.__counts = [];
    new MutationObserver(() => window.__counts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
  });
  const tr = Date.now();
  await page.click('#btn-pause');
  await page.waitForSelector('body[data-state="resuming"]', { timeout: 2000 });
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${out}/${name}-7-resuming.png` });
  await page.waitForSelector('body[data-state="playing"]', { timeout: 8000 });
  const resumeSec = (Date.now() - tr) / 1000;
  const counts = await page.evaluate(() => window.__counts);
  const idx = ['4', '3', '2', '1'].map((t) => counts.indexOf(t));
  check(idx.every((i, k) => i >= 0 && (k === 0 || i > idx[k - 1])), `counted back in: ${counts.join(' ')}`);
  const bar = (4 * 60) / before;
  check(Math.abs(resumeSec - (bar + 0.3)) < 0.7, `back on "1" ${resumeSec.toFixed(1)} s after Resume (a bar is ${bar.toFixed(1)} s)`);
  await page.waitForTimeout(4000);

  // End in 2 bars: the red line runs out, one big hit, then the review.
  const te = Date.now();
  await page.click('[data-end="2"]');
  check((await page.getAttribute('[data-end="2"]', 'aria-pressed')) === 'true', 'End in 2 bars is under way');
  check(await waitFor(page, '#stopline.on', 3000), 'the red line shows');
  await page.waitForTimeout(300);
  const fill = await page.$eval('#stopline i', (i) => Math.round(i.getBoundingClientRect().width));
  check(fill > 20, `the red line is drawn (${fill} px)`);
  const pressed = await page.$eval('[data-end="2"]', (b) => getComputedStyle(b).backgroundImage);
  check(pressed.includes('gradient'), 'the End button shows it is under way');
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/${name}-8-ending.png` });
  check(await waitFor(page, 'body[data-state="saving"], body[data-state="review"]', 20000), 'the song ends by itself');
  const endSec = (Date.now() - te) / 1000;
  check(endSec > 2 * bar && endSec < 3 * bar + 2.2 + 1.5, `it stopped ${endSec.toFixed(1)} s after End (2 to 3 bars of ${bar.toFixed(1)} s, then 2.2 s to ring)`);
  const r = await review(name, j, (p, full) => trimAndSave(name, p, full));
  check(r.files.length === 1 && r.files[0].name.endsWith('.mp3'), `one MP3 file (${r.files.map((f) => f.name).join(', ')})`);
  check(r.files[0]?.bytes.length > 50000, `MP3 has audio (${Math.round((r.files[0]?.bytes.length ?? 0) / 1024)} KB)`);
  // The count-in (about 3 s) and the pause (about 4.5 s with the count back in) are left out.
  check(r.durations[0] > 15 && r.durations[0] < r.jamSec - 3 - 4, `MP3 plays for ${r.durations[0]?.toFixed(1)} s of a ${r.jamSec.toFixed(0)} s session`);
}

/** Jam 2: an ending called off, then the drum track's timing. */
async function laptopJam(browser) {
  const name = 'laptop-wav-stems';
  const j = await begin(browser, { name, viewport: { width: 1366, height: 900 }, settings: { format: 'wav', tracks: 'stems' }, expectBpm: BPM });
  const { page } = j;
  await page.waitForTimeout(6000);
  const lay = await page.evaluate(() => ({ sh: document.scrollingElement.scrollHeight, h: innerHeight }));
  check(lay.sh <= lay.h + 1, `the jam fits the screen (${lay.sh} px tall, screen ${lay.h})`);
  const room = await roomOf(page);
  check(room.chipsOver <= 1, `every style is in view (${room.chipsOver} px hidden)`);
  check(room.ctlOver <= 1, `the controls fit without scrolling (${room.ctlOver} px over)`);
  check(room.padH >= 150, `the drum grid uses the room (${room.padH} px tall)`);
  await page.click('[data-end="4"]');
  check(await waitFor(page, '#stopline.on', 3000), 'End in 4 bars shows the red line');
  await page.screenshot({ path: `${out}/${name}-5-ending.png` });
  await page.waitForTimeout(1200);
  await page.keyboard.press('4');
  await page.waitForTimeout(400);
  check((await page.getAttribute('[data-end="4"]', 'aria-pressed')) === 'false', 'pressing it again calls the ending off');
  check(!(await page.$('#stopline.on')), 'the red line goes away');
  await page.waitForTimeout(7000);
  check((await page.getAttribute('body', 'data-state')) === 'playing', 'the drums play on');
  await page.screenshot({ path: `${out}/${name}-6-playing.png` });
  await page.click('#btn-stop');
  const r = await review(name, j);
  check(r.files.length === 2, `two files (${r.files.map((f) => f.name).join(', ')})`);
  const gtr = r.files.find((f) => f.name.endsWith('-you.wav'));
  const drm = r.files.find((f) => f.name.endsWith('-drums.wav'));
  if (!gtr || !drm) return;
  const G = readWav(gtr.bytes);
  const D = readWav(drm.bytes);
  const g = G.channels[0];
  const d = D.channels[0].map((v, i) => 0.5 * (v + D.channels[1][i]));
  const peak = (x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  check(peak(g) > 0.05, `your track has sound (peak ${peak(g).toFixed(2)})`);
  check(peak(d) > 0.05, `drum track has sound (peak ${peak(d).toFixed(2)})`);
  check(Math.abs(g.length - d.length) < 10, 'tracks are the same length');
  // The recording starts at the count-in's beep or the first strum, not before.
  const lead = g.findIndex((v) => Math.abs(v) > 0.2 * peak(g)) / G.sampleRate;
  check(lead >= 0 && lead < 1.2, `the guitar comes in ${lead.toFixed(2)} s into the recording`);
  // Each drum hit against the beats the fake guitar was played to.
  const off = startInSource(g, guitar.audio, G.sampleRate);
  const len = guitar.audio.length / guitar.sampleRate;
  const beats = [...guitar.beats, ...guitar.beats.map((t) => t + len)].map((t) => t - off);
  const diffs = [];
  for (const t of attacks(d, D.sampleRate)) {
    const nb = beats.reduce((p, q) => (Math.abs(q - t) < Math.abs(p - t) ? q : p));
    if (Math.abs(t - nb) < 0.06) diffs.push((t - nb) * 1000);
  }
  diffs.sort((p, q) => p - q);
  const med = diffs[diffs.length >> 1] ?? NaN;
  check(diffs.length >= 12 && Math.abs(med) <= 12, `drums land on the beat (median ${med.toFixed(1)} ms over ${diffs.length} hits)`);
}

/** Jam 3: a hummed tune; when it stops, the red line and the end of the song. */
async function humJam(browser) {
  const name = 'phone-hum';
  // A tune locks a little less exactly than strums (soft attacks), and the follower takes up the rest: within 2.5% is the same tempo.
  const j = await begin(browser, { name, viewport: { width: 412, height: 780 }, settings: {}, expectBpm: HUM_BPM, bpmTol: 0.025 * HUM_BPM });
  const { page, t0 } = j;
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${out}/${name}-5-playing.png` });
  // The humming stops HUM_END seconds after Start (the fake microphone starts with the count-in).
  const untilQuiet = HUM_END * 1000 - (Date.now() - t0);
  check(untilQuiet > 2000, `the drums were in ${(untilQuiet / 1000).toFixed(1)} s before the humming stops`);
  check(await waitFor(page, '#stopline.on', untilQuiet + 6000), 'the red line shows when the humming stops');
  const tLine = Date.now();
  check(tLine - t0 > HUM_END * 1000, `not before then (${((tLine - t0) / 1000 - HUM_END).toFixed(1)} s after it)`);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}/${name}-6-red-line.png` });
  check(await waitFor(page, 'body[data-state="listening"]', 12000), 'the drums end the song and listen again');
  const endSec = (Date.now() - tLine) / 1000;
  check(endSec > 1 && endSec < 9, `${endSec.toFixed(1)} s from the red line to the end`);
  await page.waitForTimeout(800);
  await page.click('#btn-stop');
  await review(name, j);
}

/** Jam 5: the app's own drums in the microphone (played back 140 ms late, 2 dB over the guitar); when the strumming stops, the song ends all the same. */
async function echoJam(browser) {
  const name = 'phone-echo';
  const j = await begin(browser, { name, viewport: { width: 390, height: 844 }, settings: { format: 'wav', tracks: 'stems' }, expectBpm: BPM, query: 'echo=140,6&debug' });
  const { page, t0, logs } = j;
  const echo = logs.map((l) => /^\[sd\] echo (\{.*\})$/.exec(l)).filter(Boolean).map((m) => JSON.parse(m[1]));
  check(echo.length > 0 && Math.abs(echo[0].delayMs - 140) < 1, `it finds its own sound in the microphone, ${echo[0]?.delayMs} ms late (played back at 140)`);
  await page.evaluate(() => {
    const el = document.querySelector('#stopline');
    window.__lines = [];
    new MutationObserver(() => el.classList.contains('on') && window.__lines.push(Date.now())).observe(el, { attributes: true, attributeFilter: ['class'] });
  });
  const untilQuiet = ECHO_END * 1000 - (Date.now() - t0);
  check(untilQuiet > 8000, `the drums were in ${(untilQuiet / 1000).toFixed(1)} s before the strumming stops`);
  await page.waitForTimeout(untilQuiet - 5000);
  await page.screenshot({ path: `${out}/${name}-5-playing.png` });
  const early = await page.evaluate(() => window.__lines.length);
  check(early === 0 && (await page.getAttribute('body', 'data-state')) === 'playing', 'no red line while the strumming goes on');
  check(await waitFor(page, '#stopline.on', 5000 + 8000), 'the red line shows when the strumming stops, with the drums still in the microphone');
  const tLine = Date.now();
  check(tLine - t0 > ECHO_END * 1000, `not before then (${((tLine - t0) / 1000 - ECHO_END).toFixed(1)} s after it)`);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}/${name}-6-red-line.png` });
  check(await waitFor(page, 'body[data-state="listening"]', 12000), 'the drums end the song and listen again');
  const endSec = (Date.now() - tLine) / 1000;
  check(endSec > 1 && endSec < 9, `${endSec.toFixed(1)} s from the red line to the end`);
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${out}/${name}-7-listening.png` });
  const title = await page.textContent('#listen-title');
  check((await page.getAttribute('body', 'data-state')) === 'listening', `and keeps listening in the quiet ("${title}")`);
  await page.click('#btn-stop');
  const r = await review(name, j);
  const you = r.files.find((f) => f.name.endsWith('-you.wav'));
  const drm = r.files.find((f) => f.name.endsWith('-drums.wav'));
  if (!you || !drm) return check(false, `two stems to check (${r.files.map((f) => f.name).join(', ')})`);
  const G = readWav(you.bytes);
  const D = readWav(drm.bytes);
  const sr = G.sampleRate;
  const g = G.channels[0];
  const d = D.channels[0];
  const rms = (x, a, b) => {
    const i0 = Math.max(0, Math.round(a * sr));
    const i1 = Math.min(x.length, Math.round(b * sr));
    let p = 0;
    for (let i = i0; i < i1; i++) p += x[i] * x[i];
    return Math.sqrt(p / Math.max(1, i1 - i0));
  };
  // Where the strumming stops in the recording; the drums play on from there to the end of the song.
  const end = ECHO_END - startInSource(g, echoAudio, sr);
  const hits = attacks(d, sr).filter((t) => t > end + 1);
  check(hits.length >= 4, `the drums play on after the strumming (${hits.length} hits)`);
  const last = hits[hits.length - 1] ?? end + 2;
  // Your track is brought to a set level, so it is measured against itself: what is left of the drums after the strumming, against the strumming.
  const under = 20 * Math.log10(rms(g, end - 8, end - 0.5) / rms(g, end + 1, last));
  check(under > 16, `your track leaves the drums out: what is left of them is ${under.toFixed(1)} dB under your playing (the microphone heard them about 2 dB over it)`);
}

/** Jam 6: Practice my timing. The fake guitar's beat lands anywhere against the drums', so this checks that it all works, not a score. */
async function practiceJam(browser) {
  const name = 'phone-practice';
  console.log(`\n== ${name} (390x844, practice at ${BPM} BPM)`);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript((s) => localStorage.setItem('strummer-drummer:settings:v1', JSON.stringify(s)), { machineBpm: BPM });
  await page.goto(url, { waitUntil: 'networkidle' });
  check((await page.textContent('#btn-practice')).includes(`${BPM} BPM`), 'Practice is on the start screen, at the drum machine tempo');
  await page.click('#btn-practice');
  check(await waitFor(page, 'body[data-state="playing"]', 10000), 'Practice starts the drums');
  check(await waitFor(page, '#timing', 3000), 'the timing needle shows');
  check(!(await page.isVisible('#mic-meter')), "in the mic bar's place");
  check((await page.textContent('#now-playing')).includes('practice'), `now playing: ${await page.textContent('#now-playing')}`);
  await page.evaluate(() => {
    window.__hits = 0;
    new MutationObserver(() => window.__hits++).observe(document.querySelector('#tm-dot'), { attributes: true, attributeFilter: ['style'] });
  });
  await page.waitForTimeout(9000);
  const hits = await page.evaluate(() => window.__hits);
  check(hits >= 10, `the needle moves with the strums (${hits} in 9 s)`);
  const lay = await page.evaluate(() => ({ sh: document.scrollingElement.scrollHeight, h: innerHeight }));
  check(lay.sh <= lay.h + 1, `the jam still fits the screen (${lay.sh} px tall, screen ${lay.h})`);
  await page.screenshot({ path: `${out}/${name}-1-playing.png` });
  await page.click('#btn-stop');
  check(await waitFor(page, '#practice-result', 15000), 'the review shows your timing');
  const res = await page.$eval('#practice-result', (el) => ({
    on: el.querySelector('#pr-on').textContent,
    lean: `${el.querySelector('#pr-lean').textContent} (${el.querySelector('#pr-lean-label').textContent})`,
    spread: el.querySelector('#pr-spread').textContent,
    bars: el.querySelectorAll('#pr-chart rect').length,
    note: el.querySelector('#pr-note').textContent,
  }));
  check(/^\d+%$/.test(res.on) && res.bars >= 3, `on the beat ${res.on}, ${res.lean}, wander ${res.spread}, ${res.bars} bars charted`);
  console.log(`       "${res.note}"`);
  await page.screenshot({ path: `${out}/${name}-2-review.png`, fullPage: true });
  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
  await ctx.close();
}

/** Linear resampling, enough to line up envelopes and waveforms. */
function resample(x, from, to) {
  const y = new Float32Array(Math.floor((x.length * to) / from));
  for (let i = 0; i < y.length; i++) {
    const p = (i * from) / to;
    const j = Math.floor(p);
    const f = p - j;
    y[i] = (x[j] ?? 0) * (1 - f) + (x[j + 1] ?? 0) * f;
  }
  return y;
}

/** Where the recording starts in the fake microphone's file (which loops), in seconds. */
function startInSource(rec, src, sr, srcRate = 48000) {
  // The browser may record at another rate than the file (44.1 kHz on some sound cards).
  if (srcRate !== sr) src = resample(src, srcRate, sr);
  const hop = Math.round(sr * 0.005);
  const env = (x) => {
    const n = Math.floor(x.length / hop);
    const e = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      let p = 0;
      for (let m = k * hop; m < (k + 1) * hop; m++) p += x[m] * x[m];
      e[k] = Math.sqrt(p / hop);
    }
    const mean = e.reduce((p, q) => p + q, 0) / n;
    return e.map((v) => v - mean);
  };
  const twice = new Float32Array(src.length * 2);
  twice.set(src);
  twice.set(src, src.length);
  const a = env(twice);
  const b = env(rec.subarray(0, Math.min(rec.length, 15 * sr)));
  let best = 0;
  let bestV = -Infinity;
  for (let lag = 0; lag + b.length <= a.length; lag++) {
    let p = 0;
    for (let k = 0; k < b.length; k++) p += b[k] * a[k + lag];
    if (p > bestV) [bestV, best] = [p, lag];
  }
  // Then to the sample, on the waveform.
  const seg = rec.subarray(2 * sr, 6 * sr);
  let fine = best * hop;
  let fineV = -Infinity;
  for (let o = Math.max(0, (best - 1) * hop); o <= (best + 1) * hop; o++) {
    let p = 0;
    for (let k = 0; k < seg.length; k += 2) p += seg[k] * twice[o + 2 * sr + k];
    if (p > fineV) [fineV, fine] = [p, o];
  }
  return fine / sr;
}

/** Times of sharp attacks (drum hits): rises in the energy of the differentiated signal, 1 ms hops. */
function attacks(x, sr) {
  const h = Math.round(sr / 1000);
  const n = Math.floor(x.length / h);
  const e = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    let p = 0;
    for (let m = k * h; m < (k + 1) * h; m++) {
      const dd = x[m] - (m ? x[m - 1] : 0);
      p += dd * dd;
    }
    e[k] = Math.log(1e-12 + p);
  }
  const res = [];
  for (let k = 3; k < n - 1; k++) {
    if (e[k] - e[k - 3] > 4 && e[k] >= e[k + 1] - 0.2 && (!res.length || k - res[res.length - 1] > 60)) res.push(k);
  }
  return res.map((k) => (k * h) / sr);
}

/** The home screen's extras, and a saved favourite started as a drum machine. */
async function extras(browser) {
  const name = 'phone-extras';
  console.log(`\n== ${name} (390x844, one saved favourite)`);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  const fav = { style: 'rock', instrument: 'kit', bpm: 120, energy: 'auto' };
  await page.addInitScript((s) => localStorage.setItem('strummer-drummer:settings:v1', JSON.stringify(s)), { favourites: [fav] });
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.screenshot({ path: `${out}/${name}-1-home.png`, fullPage: true });

  // Three small icons top right, and no footer.
  const icons = await page.$$eval('#btn-support, #btn-help, #btn-settings', (els) =>
    els.map((e) => e.getBoundingClientRect()).map((b) => ({ top: b.top, right: b.right, w: b.width })),
  );
  check(icons.length === 3 && icons.every((b) => b.top < 80 && b.right > 390 - 190 && b.w > 0 && b.w <= 64), `support, help and settings sit top right (at ${icons.map((b) => Math.round(b.right)).join(', ')} px)`);
  check(!(await page.evaluate(() => document.body.innerText.includes('Free & open source'))), 'no footer on the home screen');
  const labels = await page.$$eval('.top-actions .icon-label', (els) => els.map((e) => e.textContent.trim()));
  check(labels.join(',') === 'Support,Help,Settings', `the icons say what they are (${labels.join(', ')})`);
  const styles = await page.$eval('#screen-home [data-control="style"]', (el) => {
    const box = el.getBoundingClientRect();
    const chips = [...el.querySelectorAll('button')].map((b) => b.getBoundingClientRect());
    return { n: chips.length, cut: chips.filter((c) => c.left < box.left - 1 || c.right > box.right + 1).length, groups: [...el.querySelectorAll('.chip-group-label')].map((g) => g.textContent) };
  });
  check(styles.n === 17 && styles.cut === 0, `all ${styles.n} styles are in view on the start screen (${styles.cut} cut off)`);
  check(styles.groups.join(',') === 'Western,Latin & Caribbean,Indian', `in groups: ${styles.groups.join(', ')}`);
  check(/No mic needed/.test(await page.textContent('#btn-machine')), 'the drum machine says it needs no mic');
  const feats = await page.$$eval('.features li b', (bs) => bs.map((b) => b.textContent));
  check(feats.length === 6, `what it can do: ${feats.join(', ')}`);
  await page.click('#btn-demo');
  await page.waitForTimeout(2500);
  const demo = await page.$eval('#btn-demo', (b) => ({ on: b.getAttribute('aria-pressed'), p: parseFloat(b.style.getPropertyValue('--p')), left: document.querySelector('#demo-time').textContent }));
  check(demo.on === 'true' && demo.p > 0.05, `the demo plays (${Math.round(demo.p * 100)}% in, ${demo.left} left)`);
  await page.click('#btn-demo');
  check((await page.getAttribute('#btn-demo', 'aria-pressed')) === 'false', 'and pauses');
  await page.click('#btn-settings');
  const about = await page.$$eval('#settings .about a', (as) => as.map((a) => a.textContent.trim()));
  check(about.includes('Code') && about.includes('Credits'), `Settings links to the code and the credits (${about.join(', ')})`);
  await page.keyboard.press('Escape');

  // Buy me a beer: the QR code, Save QR image, and the UPI details to copy.
  await page.click('#btn-support');
  check(await waitFor(page, '#support[open]', 2000), 'the beer icon opens the support sheet');
  await page.waitForTimeout(400);
  const qr = await page.$eval('#upi-qr', (svg) => {
    const b = svg.getBoundingClientRect();
    return { w: b.width, h: b.height, modules: (svg.querySelector('path')?.getAttribute('d') ?? '').split('M').length - 1 };
  });
  check(qr.modules > 300 && qr.w >= 160 && Math.abs(qr.w - qr.h) < 2, `the QR code is drawn (${Math.round(qr.w)} px, ${qr.modules} modules)`);
  const codes = await page.$$eval('#support code', (cs) => cs.map((c) => c.textContent.trim()));
  check(codes.length === 1 && codes[0].includes('@'), 'the UPI ID is there to copy');
  check(!/\d{10}/.test(await page.textContent('#support')), 'and no phone number');
  const dl = await Promise.all([page.waitForEvent('download', { timeout: 5000 }), page.click('#btn-save-qr')]).then(([d]) => d, () => null);
  const png = dl ? readFileSync(await dl.path()) : null;
  check(!!png && png.length > 1000 && png[1] === 0x50, `Save QR image downloads a PNG (${dl?.suggestedFilename() ?? 'nothing'})`);
  await page.screenshot({ path: `${out}/${name}-2-support.png` });
  await page.keyboard.press('Escape');

  // The favourite starts the drum machine, which keeps its tempo whatever it hears.
  check(await page.isVisible('#btn-machine'), 'the drum machine is on the home screen');
  const chip = (await page.textContent('#favs .fav-go')) ?? '';
  check(chip.includes('Rock') && chip.includes('120'), `the saved favourite is there (${chip.trim()})`);
  const t0 = Date.now();
  await page.click('#favs .fav-go');
  check(await waitFor(page, 'body[data-screen="jam"][data-state="playing"]', 9000), `the favourite starts the drum machine (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  await page.waitForTimeout(6000);
  const now = await page.textContent('#now-playing');
  check((await bpmNow(page)) === 120, `it keeps 120 BPM with the guitar at ${BPM}`);
  check(now.includes('drum machine') && now.includes('Rock'), `now playing: ${now}`);
  check(!(await page.isVisible('#btn-support')), 'the beer icon is out of the way while jamming');
  await page.screenshot({ path: `${out}/${name}-3-machine.png` });
  check((await page.getAttribute('body', 'data-state')) === 'playing', 'the drum machine plays on');
  await page.click('#btn-stop');
  check(await waitFor(page, 'body[data-state="review"]', 15000), 'Stop ends it');
  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
  await ctx.close();

  // The microphone blocked: Start says so and points to the drum machine, which plays the drums on their own.
  const noMic = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const p2 = await noMic.newPage();
  const errs2 = [];
  p2.on('pageerror', (e) => errs2.push(e.message));
  await p2.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
  });
  await p2.goto(url, { waitUntil: 'networkidle' });
  await p2.click('#btn-start');
  await p2.waitForTimeout(1500);
  const said = (await p2.textContent('#toast')).trim();
  check(/blocked/i.test(said) && /Drum machine/.test(said), `a blocked mic says so and points to the drum machine ("${said}")`);
  await p2.click('#btn-machine');
  const alone = await waitFor(p2, 'body[data-state="playing"]', 8000);
  check(alone, `the drum machine plays without the mic${alone ? '' : ` (it says "${(await p2.textContent('#toast')).trim()}")`}`);
  await p2.waitForTimeout(2500);
  await p2.screenshot({ path: `${out}/${name}-4-no-mic.png` });
  if (alone) {
    await p2.click('#btn-stop');
    check(await waitFor(p2, 'body[data-state="review"]', 15000), 'and stops to a recording of the drums');
  }
  check(errs2.length === 0, `no page errors without a mic${errs2.length ? ': ' + errs2.join(' | ') : ''}`);
  await noMic.close();
}

const only = process.env.E2E_ONLY ?? '';
const guitarBrowser = await launch(guitarWav);
try {
  if (!only || only.includes('phone')) await phoneJam(guitarBrowser);
  if (!only || only.includes('laptop')) await laptopJam(guitarBrowser);
  if (!only || only.includes('extras')) await extras(guitarBrowser);
  if (!only || only.includes('practice')) await practiceJam(guitarBrowser);
} finally {
  await guitarBrowser.close();
}
for (const [key, wav, jam] of [['hum', humWav, humJam], ['echo', echoWav, echoJam]]) {
  if (only && !only.includes(key)) continue;
  const b = await launch(wav);
  try {
    await jam(b);
  } finally {
    await b.close();
  }
}

console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nAll end-to-end checks passed.');
console.log(`Screenshots and recordings: ${out}`);
process.exit(failures.length ? 1 : 0);
