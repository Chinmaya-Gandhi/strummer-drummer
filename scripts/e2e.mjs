// End-to-end check in a real browser (Edge or Chrome) with a fake microphone
// that plays a synthetic strummed guitar, starting just after the count-in.
// Runs two jams: an MP3 mix on a phone screen (after calling off one count-in),
// and WAV stems on a laptop screen, whose drum track is checked for timing
// against the guitar track.
//
//   node scripts/e2e.mjs [url]     (default: the live site)
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PATTERNS, renderStrums } from './lib/guitar.mjs';
import { readWav, writeWav16 } from './lib/wav.mjs';

const url = process.argv[2] ?? 'https://chinmaya-gandhi.github.io/strummer-drummer/';
const out = resolve('test-output/e2e');
mkdirSync(out, { recursive: true });
const BPM = 112;

// The microphone starts as the count-in does: the player comes in about half a second after its last beep.
const guitar = renderStrums({ bpm: BPM, bars: 40, pattern: PATTERNS.folk, sampleRate: 48000, startDelay: 3.7, level: 0.3, seed: 3 });
const wavPath = resolve(out, 'fake-mic-guitar.wav');
writeFileSync(wavPath, writeWav16([guitar.audio], guitar.sampleRate));

async function launch() {
  const args = [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${wavPath}`,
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

async function jam(browser, { name, viewport, settings, playSec, cancelFirst = false }) {
  console.log(`\n== ${name} (${viewport.width}x${viewport.height}, ${settings.format ?? 'mp3'} ${settings.tracks ?? 'mix'})`);
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript((s) => localStorage.setItem('strummer-drummer:settings:v1', JSON.stringify(s)), settings);
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.screenshot({ path: `${out}/${name}-1-home.png`, fullPage: true });

  if (cancelFirst) {
    await page.click('#btn-start');
    await page.waitForSelector('body[data-state="countdown"]', { timeout: 20000 });
    await page.waitForTimeout(800);
    check((await page.textContent('#btn-stop')).includes('Cancel'), 'the stop button reads Cancel during the count-in');
    await page.click('#btn-stop');
    const back = await page.waitForSelector('body[data-state="idle"]', { timeout: 3000 }).then(() => true, () => false);
    check(back, 'calling off the count-in goes back home');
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
  check(Math.abs(bpm - BPM) <= 1, `tempo ${bpm} BPM (expected ${BPM})`);
  check(lockSec < 8, `locked ${lockSec.toFixed(1)} s after the count-in`);
  console.log(`       playing: ${now}`);

  await page.waitForTimeout(playSec * 1000);
  await page.screenshot({ path: `${out}/${name}-5-playing.png` });
  // Try the live controls.
  await page.click('[data-control="instrument"] button[data-value="bongos"] >> nth=-1');
  await page.waitForTimeout(3000);
  await page.click('#btn-stop');
  await page.waitForSelector('body[data-state="review"]', { timeout: 30000 });
  await page.waitForTimeout(1000);
  await page.screenshot({ path: `${out}/${name}-6-review.png`, fullPage: true });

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
  for (const f of files) writeFileSync(`${out}/${f.name}`, Buffer.from(f.b64, 'base64'));
  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
  await ctx.close();
  return { files: files.map((f) => ({ name: f.name, bytes: Buffer.from(f.b64, 'base64') })), durations, jamSec: (Date.now() - t0) / 1000 };
}

/** Where the recording starts in the fake microphone's file (which loops), in seconds. */
function startInSource(rec, src, sr) {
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
  const out = [];
  for (let k = 3; k < n - 1; k++) {
    if (e[k] - e[k - 3] > 4 && e[k] >= e[k + 1] - 0.2 && (!out.length || k - out[out.length - 1] > 60)) out.push(k);
  }
  return out.map((k) => (k * h) / sr);
}

const browser = await launch();
try {
  const a = await jam(browser, { name: 'phone-mp3', viewport: { width: 390, height: 844 }, settings: {}, playSec: 10, cancelFirst: true });
  check(a.files.length === 1 && a.files[0].name.endsWith('.mp3'), `one MP3 file (${a.files.map((f) => f.name).join(', ')})`);
  check(a.files[0]?.bytes.length > 50000, `MP3 has audio (${Math.round((a.files[0]?.bytes.length ?? 0) / 1024)} KB)`);
  check(a.durations[0] > 8, `MP3 plays for ${a.durations[0]?.toFixed(1)} s`);

  const b = await jam(browser, {
    name: 'laptop-wav-stems',
    viewport: { width: 1366, height: 900 },
    settings: { format: 'wav', tracks: 'stems' },
    playSec: 12,
  });
  check(b.files.length === 2, `two files (${b.files.map((f) => f.name).join(', ')})`);
  const gtr = b.files.find((f) => f.name.endsWith('-guitar.wav'));
  const drm = b.files.find((f) => f.name.endsWith('-drums.wav'));
  if (gtr && drm) {
    const G = readWav(gtr.bytes);
    const D = readWav(drm.bytes);
    const g = G.channels[0];
    const d = D.channels[0].map((v, i) => 0.5 * (v + D.channels[1][i]));
    const peak = (x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    check(peak(g) > 0.05, `guitar track has sound (peak ${peak(g).toFixed(2)})`);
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
} finally {
  await browser.close();
}

console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nAll end-to-end checks passed.');
console.log(`Screenshots and recordings: ${out}`);
process.exit(failures.length ? 1 : 0);
