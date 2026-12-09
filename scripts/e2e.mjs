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

/** Spiky onset envelope: rises in log energy of the differentiated signal, 2 ms hops. */
function onsetEnvelope(x, sr) {
  const hop = Math.round(sr * 0.002);
  const n = Math.floor(x.length / hop);
  const e = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) {
      const d = x[j] - (j ? x[j - 1] : 0);
      s += d * d;
    }
    e[i] = Math.log(1e-10 + s);
  }
  const o = new Float64Array(n);
  for (let i = 1; i < n; i++) o[i] = Math.max(0, e[i] - e[i - 1]);
  return o;
}

function bestLag(a, b, maxLag) {
  let best = 0;
  let bestV = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = Math.max(0, -lag); i < Math.min(a.length, b.length - lag); i++) s += a[i] * b[i + lag];
    if (s > bestV) {
      bestV = s;
      best = lag;
    }
  }
  return best;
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
    const lag = bestLag(onsetEnvelope(g, G.sampleRate), onsetEnvelope(d, D.sampleRate), 40) * 2;
    check(Math.abs(lag) <= 12, `drums line up with the guitar (offset ${lag} ms)`);
  }
} finally {
  await browser.close();
}

console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nAll end-to-end checks passed.');
console.log(`Screenshots and recordings: ${out}`);
process.exit(failures.length ? 1 : 0);
