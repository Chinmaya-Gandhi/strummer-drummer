// Renders the app icons and the link-preview image from public/logo.svg,
// using the installed Edge or Chrome through playwright-core.
//   node scripts/make-icons.mjs
import { chromium } from 'playwright-core';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const svg = readFileSync(join(root, 'public/logo.svg'), 'utf8');
const logo = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
mkdirSync(join(root, 'public/icons'), { recursive: true });

export async function launch() {
  for (const channel of ['msedge', 'chrome']) {
    try {
      return await chromium.launch({ channel });
    } catch {
      /* try the next one */
    }
  }
  throw new Error('Needs Microsoft Edge or Google Chrome installed.');
}

const BG = 'radial-gradient(120% 90% at 20% 0%, #3a1d2c 0%, #0d0a12 60%), #0d0a12';

const browser = await launch();
const page = await browser.newPage();

async function icon(file, size, { scale, radius, bg = true }) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0">
    <div style="width:${size}px;height:${size}px;display:grid;place-items:center;border-radius:${radius}px;background:${bg ? BG : 'transparent'}">
      <img src="${logo}" style="width:${size * scale}px;height:${size * scale}px;filter:drop-shadow(0 ${size / 40}px ${size / 18}px rgba(255,80,90,.45))">
    </div></body></html>`);
  await page.screenshot({ path: join(root, 'public', file), omitBackground: true });
  console.log('wrote', file);
}

await icon('icons/icon-192.png', 192, { scale: 0.84, radius: 42 });
await icon('icons/icon-512.png', 512, { scale: 0.84, radius: 112 });
// Maskable: the pick stays inside the central safe circle (radius 40%).
await icon('icons/icon-maskable-512.png', 512, { scale: 0.8, radius: 0 });
await icon('icons/apple-touch-icon.png', 180, { scale: 0.82, radius: 0 });

// Link preview (Open Graph), 1200 x 630.
await page.setViewportSize({ width: 1200, height: 630 });
await page.setContent(`<html><body style="margin:0;font-family:'Segoe UI',system-ui,sans-serif">
  <div style="width:1200px;height:630px;box-sizing:border-box;padding:80px 90px;color:#f6f1ea;
    background:radial-gradient(900px 520px at 0% 0%, rgba(255,138,61,.28), transparent 60%),
    radial-gradient(800px 600px at 100% 100%, rgba(139,108,255,.28), transparent 60%), #0d0a12;
    display:flex;align-items:center;gap:48px">
    <img src="${logo}" style="width:280px;height:280px;filter:drop-shadow(0 20px 50px rgba(255,80,90,.45))">
    <div>
      <div style="font-size:30px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#ffb347">Strummer Drummer</div>
      <div style="font-size:68px;line-height:1.04;white-space:nowrap;font-weight:800;letter-spacing:-.035em;margin:18px 0 26px">Play guitar.<br>
        <span style="background:linear-gradient(135deg,#ffb347,#ff4f6d);-webkit-background-clip:text;color:transparent">A drummer joins in.</span></div>
      <div style="font-size:28px;color:#a8a0b4">Drums, bongos, cajón · Free · No sign-up</div>
    </div>
  </div></body></html>`);
await page.screenshot({ path: join(root, 'public/og-image.png') });
console.log('wrote og-image.png');

await browser.close();
