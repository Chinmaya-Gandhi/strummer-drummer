// Makes public/demo/demo.mp3, the start screen's demo, with the app itself: a
// strummed guitar through Edge's fake microphone, the drum kit joining in, and
// "End in 1 bar", in the Pop style. The guitar comes in 3 s before the drums.
//
//   node scripts/make-demo.mjs <url of a built site, e.g. http://localhost:4173/strummer-drummer/>
//
// To use a real recording instead, replace public/demo/demo.mp3 (and the
// seconds in index.html's #btn-demo data-sec and #demo-time).
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Mp3Encoder } from '@breezystack/lamejs';
import { PATTERNS, renderStrums } from './lib/guitar.mjs';
import { readWav, writeWav16 } from './lib/wav.mjs';

const url = process.argv[2];
if (!url) throw new Error('Usage: node scripts/make-demo.mjs <url>');
const tmp = resolve('test-output/demo');
mkdirSync(tmp, { recursive: true });
const BPM = 104;
const gtr = renderStrums({ bpm: BPM, bars: 30, pattern: PATTERNS.folk, sampleRate: 48000, startDelay: 3.7, level: 0.32, seed: 11, chords: ['G', 'D', 'Em', 'C'] });
const micWav = resolve(tmp, 'fake-mic.wav');
writeFileSync(micWav, writeWav16([gtr.audio], gtr.sampleRate));

const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${micWav}`, '--autoplay-policy=no-user-gesture-required'];
let browser;
for (const channel of ['msedge', 'chrome']) {
  try {
    browser = await chromium.launch({ channel, args });
    break;
  } catch {
    /* next */
  }
}
if (!browser) throw new Error('Needs Microsoft Edge or Google Chrome installed.');
// A take whose lock is within half a BPM of the guitar, so the drums are tight from the first hit (up to five tries).
let files;
for (let take = 1; take <= 5 && !files; take++) {
  const page = await browser.newPage();
  let lock = NaN;
  page.on('console', (m) => {
    const hit = /^\[sd\] lock (\{.*\})$/.exec(m.text());
    if (hit) lock = JSON.parse(hit[1]).bpm;
  });
  await page.addInitScript((s) => localStorage.setItem('strummer-drummer:settings:v1', JSON.stringify(s)), { format: 'wav', tracks: 'stems', instrument: 'kit', style: 'pop' });
  await page.goto(url + (url.includes('?') ? '&' : '?') + 'debug', { waitUntil: 'networkidle' });
  await page.click('#btn-start');
  await page.waitForSelector('body[data-state="playing"]', { timeout: 30000 });
  console.log(`take ${take}: ${await page.textContent('#now-playing')}, locked at ${lock.toFixed(2)} BPM (guitar ${BPM})`);
  if (!(Math.abs(lock - BPM) <= 0.5)) {
    await page.close();
    continue;
  }
  await page.waitForTimeout(8000);
  await page.click('[data-end="1"]');
  await page.waitForSelector('body[data-state="review"]', { timeout: 30000 });
  files = await page.evaluate(async () =>
  Promise.all(
    [...document.querySelectorAll('#tracks a[download]')].map(async (a) => {
      const u8 = new Uint8Array(await (await fetch(a.href)).arrayBuffer());
      let s = '';
      for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
      return { name: a.download, b64: btoa(s) };
    }),
  ),
  );
}
await browser.close();
if (!files) throw new Error('No take locked within half a BPM.');
const wav = (end) => readWav(Buffer.from(files.find((f) => f.name.endsWith(end)).b64, 'base64'));
const you = wav('-you.wav');
const drums = wav('-drums.wav');
const sr = you.sampleRate;

// Mix as the app does (your track plus the drums), from 3 s before the first drum hit.
const [dl, dr] = drums.channels;
const peakD = dl.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const firstHit = dl.findIndex((v) => Math.abs(v) > 0.05 * peakD);
const from = Math.max(0, firstHit - 3 * sr);
const n = Math.min(you.channels[0].length, dl.length) - from;
const L = new Float32Array(n);
const R = new Float32Array(n);
for (let i = 0; i < n; i++) {
  const g = you.channels[0][from + i];
  L[i] = g + dl[from + i];
  R[i] = g + dr[from + i];
}
// Peak at -1 dBFS, a short fade in, and a fade over the last half second.
const peak = Math.max(...[L, R].map((x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0)));
const gain = 0.89 / peak;
const fadeIn = Math.round(0.02 * sr);
const fadeOut = Math.round(0.5 * sr);
for (let i = 0; i < n; i++) {
  const f = Math.min(1, i / fadeIn, (n - 1 - i) / fadeOut) * gain;
  L[i] *= f;
  R[i] *= f;
}
const enc = new Mp3Encoder(2, sr, 128);
const i16 = (x) => Int16Array.from(x, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767))));
const l16 = i16(L);
const r16 = i16(R);
const parts = [];
for (let i = 0; i < n; i += 1152) {
  const b = enc.encodeBuffer(l16.subarray(i, i + 1152), r16.subarray(i, i + 1152));
  if (b.length) parts.push(Buffer.from(b));
}
parts.push(Buffer.from(enc.flush()));
mkdirSync(resolve('public/demo'), { recursive: true });
const mp3 = Buffer.concat(parts);
writeFileSync(resolve('public/demo/demo.mp3'), mp3);
console.log(`public/demo/demo.mp3: ${(n / sr).toFixed(1)} s, ${Math.round(mp3.length / 1024)} KB, drums at ${((firstHit - from) / sr).toFixed(1)} s`);
