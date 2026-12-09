// Draws the logo: the round S + D note mark, traced from the original drawing,
// on a slim white guitar pick.
//   node scripts/make-logo.mjs            pick upright
//   node scripts/make-logo.mjs --tilt 14  pick tip leaning right (negative: left)
// Writes public/logo.svg (pick and mark), public/favicon.svg (the mark in a white
// ring, for browser tabs) and the #i-logo symbol in index.html.
// Then run make-icons.mjs to render the app icons and link preview from logo.svg.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const flag = process.argv.indexOf('--tilt');
const TILT = flag < 0 ? 0 : Number(process.argv[flag + 1]);

const AMBER = '#ffb347';
const CORAL = '#ff4f6d';
const INK = '#120d18';

// --- The mark, in the units of the original 400 px drawing ---------------------
const DISC = { x: 200, y: 200, r: 113.5 };
const HEAD = { x: 196.5, y: 268, r: 48.6 }; // note head
const TOP = { x: 229, y: 267.6, r: 138.1 }; // top edge of the D, under the flag
const FLAG = { x: 162, y: 234.2, r: 147.6 }; // inner edge of the flag
const SLOPE = 0.519; // both stem edges lean right this much per unit down
const stemLeft = (y) => 146 + SLOPE * (y - 104); // right edge of the black part
const stemRight = (y) => 189.5 + SLOPE * (y - 149); // left edge of the D, touching the head
// Inner edge of the darker fold down the D's left side, traced point by point.
const FOLD = [
  [221.5, 311], [227.5, 308], [232.5, 305], [236.5, 302], [239.5, 299], [242.5, 296],
  [244.5, 293], [246.5, 290], [248.5, 287], [250.5, 284], [252, 279], [253.2, 272],
  [253.3, 265], [252.4, 256], [251.5, 251], [247.1, 241], [242.6, 231], [238.1, 221],
  [233.7, 211], [229.3, 201], [224.8, 191], [220.4, 181], [215.9, 171], [211.5, 161],
  [208.8, 153], [209.2, 147], [212, 143.5], [216, 140.5], [220, 138.5], [224, 137.5],
  [228, 136.5], [234, 135.3], [242, 134.6], [256, 134.6],
].map(([x, y]) => ({ x, y }));

const num = (n) => +n.toFixed(2);
const at = (p) => `${num(p.x)} ${num(p.y)}`;

// The two points where circles a and b cross.
function meet(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy);
  const t = (a.r ** 2 - b.r ** 2 + d * d) / (2 * d);
  const h = Math.sqrt(a.r ** 2 - t * t);
  const mx = a.x + (t * dx) / d;
  const my = a.y + (t * dy) / d;
  return [
    { x: mx + (h * dy) / d, y: my - (h * dx) / d },
    { x: mx - (h * dy) / d, y: my + (h * dx) / d },
  ];
}

// The upper point where a stem-parallel line x = line(y) enters circle c.
function enter(line, c) {
  const a0 = line(0) - c.x;
  const A = SLOPE ** 2 + 1;
  const B = 2 * a0 * SLOPE - 2 * c.y;
  const C = a0 ** 2 + c.y ** 2 - c.r ** 2;
  const y = (-B - Math.sqrt(B * B - 4 * A * C)) / (2 * A);
  return { x: line(y), y };
}

// SVG arc along circle c from one point to another, clockwise on screen or not.
function arc(c, from, to, clockwise) {
  let turn = Math.atan2(to.y - c.y, to.x - c.x) - Math.atan2(from.y - c.y, from.x - c.x);
  if (clockwise) while (turn < 0) turn += 2 * Math.PI;
  else while (turn > 0) turn -= 2 * Math.PI;
  return `A${num(c.r)} ${num(c.r)} 0 ${Math.abs(turn) > Math.PI ? 1 : 0} ${clockwise ? 1 : 0} ${at(to)}`;
}

// A smooth curve through the points (Catmull-Rom as cubic Beziers), from the first.
function through(points) {
  let d = '';
  for (let i = 0; i < points.length - 1; i++) {
    const [p0, p1, p2, p3] = [i - 1, i, i + 1, i + 2].map((k) => points[Math.min(points.length - 1, Math.max(0, k))]);
    const c1 = { x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6 };
    const c2 = { x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6 };
    d += `C${at(c1)} ${at(c2)} ${at(p2)}`;
  }
  return d;
}

// The mark's three shapes; the note is the white left between them.
// spike: how far the black part's top point sticks out past the disc (1 = as drawn).
function markPaths(spike) {
  const tip = enter(stemLeft, { ...DISC, r: DISC.r * (1 + 0.104 * spike) });
  const base = { x: tip.x, y: DISC.y - Math.sqrt(DISC.r ** 2 - (tip.x - DISC.x) ** 2) };
  const corner = enter(stemLeft, HEAD);
  const [headOutL, headOutR] = meet(DISC, HEAD).sort((p, q) => p.x - q.x);
  const flagTip = meet(DISC, FLAG).sort((p, q) => p.y - q.y)[0];
  const flagEnd = meet(TOP, FLAG).sort((p, q) => p.y - q.y)[0];
  const n = { x: 1 / Math.hypot(1, SLOPE), y: -SLOPE / Math.hypot(1, SLOPE) }; // across the stem, rightward
  const touch = { x: HEAD.x + HEAD.r * n.x, y: HEAD.y + HEAD.r * n.y };
  // Round the D's top-left corner.
  const rf = 6;
  const fc = enter((y) => stemRight(y) + rf * Math.hypot(1, SLOPE), { ...TOP, r: TOP.r - rf });
  const fillet = { ...fc, r: rf };
  const onStem = { x: fc.x - rf * n.x, y: fc.y - rf * n.y };
  const k = TOP.r / (TOP.r - rf);
  const onTop = { x: TOP.x + (fc.x - TOP.x) * k, y: TOP.y + (fc.y - TOP.y) * k };

  const black = `M${at(tip)}L${at(corner)}${arc(HEAD, corner, headOutL, false)}${arc(DISC, headOutL, base, true)}Z`;
  const d =
    `M${at(flagTip)}${arc(DISC, flagTip, headOutR, true)}${arc(HEAD, headOutR, touch, false)}` +
    `L${at(onStem)}${arc(fillet, onStem, onTop, true)}${arc(TOP, onTop, flagEnd, true)}${arc(FLAG, flagEnd, flagTip, false)}Z`;
  const fold =
    `M${at(flagEnd)}${arc(TOP, flagEnd, onTop, false)}${arc(fillet, onTop, onStem, false)}` +
    `L${at(touch)}${arc(HEAD, touch, headOutR, true)}${through([headOutR, ...FOLD, flagEnd])}Z`;
  return { black, d, fold };
}

// Move a path made of absolute M, L, C, A and Z from mark units to a disc of
// radius r centred at (cx, cy).
function place(path, cx, cy, r) {
  const s = r / DISC.r;
  const tokens = path.match(/[MLCAZ]|-?\d*\.?\d+/g);
  const pt = () => `${num(cx + (tokens[i++] - DISC.x) * s)} ${num(cy + (tokens[i++] - DISC.y) * s)}`;
  let out = '';
  let i = 0;
  let cmd = '';
  while (i < tokens.length) {
    if (/[MLCAZ]/.test(tokens[i])) {
      cmd = tokens[i++];
      out += cmd;
      if (cmd === 'Z') continue;
    }
    if (cmd === 'C') out += `${pt()} ${pt()} ${pt()}`;
    else if (cmd === 'A') {
      const [rx, ry, rot, large, sweep] = tokens.slice(i, i + 5);
      i += 5;
      out += `${num(rx * s)} ${num(ry * s)} ${rot} ${large} ${sweep} ${pt()}`;
    } else out += pt();
  }
  return out;
}

// --- The pick --------------------------------------------------------------------
// A top circle (r1) and a rounded tip (r2, its centre `reach` below) joined by two
// bulging side arcs of radius rs. deg tilts it about the top circle's centre.
function pickPath(cx, cy, r1, reach, r2, rs, deg) {
  const t = (deg * Math.PI) / 180;
  const down = { x: Math.sin(t), y: Math.cos(t) };
  const right = { x: Math.cos(t), y: -Math.sin(t) };
  const P = (a, b) => ({ x: cx + a * right.x + b * down.x, y: cy + a * right.y + b * down.y });
  // Centre of the right side arc sits at (-a, b): tangent to both circles from inside.
  const b = (reach ** 2 - ((rs - r2) ** 2 - (rs - r1) ** 2)) / (2 * reach);
  const a = Math.sqrt((rs - r1) ** 2 - b * b);
  const d1 = Math.hypot(a, b);
  const d2 = Math.hypot(a, reach - b);
  const top = { a: (a / d1) * r1, b: (-b / d1) * r1 };
  const end = { a: (a / d2) * r2, b: reach + ((reach - b) / d2) * r2 };
  const [tl, tr, el, er] = [P(-top.a, top.b), P(top.a, top.b), P(-end.a, end.b), P(end.a, end.b)];
  const d = `M${at(tl)}A${r1} ${r1} 0 1 1 ${at(tr)}A${rs} ${rs} 0 0 1 ${at(er)}A${r2} ${r2} 0 0 1 ${at(el)}A${rs} ${rs} 0 0 1 ${at(tl)}Z`;
  // Bounding box, from points along the outline.
  const pts = [];
  for (let k = 0; k < 720; k++) {
    const th = (k / 720) * 2 * Math.PI;
    if (r1 * Math.sin(th) <= top.b) pts.push(P(r1 * Math.cos(th), r1 * Math.sin(th)));
    if (reach + r2 * Math.sin(th) >= end.b) pts.push(P(r2 * Math.cos(th), reach + r2 * Math.sin(th)));
  }
  for (const side of [-1, 1]) {
    const c = { a: -side * a, b };
    const t1 = Math.atan2(top.b - c.b, side * top.a - c.a);
    const t2 = Math.atan2(end.b - c.b, side * end.a - c.a);
    for (let k = 0; k <= 200; k++) {
      const th = t1 + ((t2 - t1) * k) / 200;
      pts.push(P(c.a + rs * Math.cos(th), c.b + rs * Math.sin(th)));
    }
  }
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  return { d, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
}

// --- Putting it together (512 units square) ---------------------------------------
const R = 170; // the mark's radius
const RIM = 16; // white pick showing around it
const pick0 = pickPath(256, 256, R + RIM, 205, 38, 360, TILT);
const cx = 256 + 256 - (pick0.box[0] + pick0.box[2]) / 2; // centre the whole drawing
const cy = 256 + 256 - (pick0.box[1] + pick0.box[3]) / 2;
const pick = pickPath(cx, cy, R + RIM, 205, 38, 360, TILT);

function gradient(id, x, y, r) {
  return (
    `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${num(x + 0.05 * r)}" y1="${num(y - r)}" x2="${num(x + r)}" y2="${num(y + r)}">` +
    `<stop offset="0" stop-color="${AMBER}"/><stop offset="1" stop-color="${CORAL}"/></linearGradient>`
  );
}
function mark(id, x, y, r, { fold = true, spike = 0.55 } = {}) {
  const m = markPaths(spike);
  return [
    `<path d="${place(m.black, x, y, r)}" fill="${INK}"/>`,
    `<path d="${place(m.d, x, y, r)}" fill="url(#${id})"/>`,
    fold ? `<path d="${place(m.fold, x, y, r)}" fill="#8f1d2c" fill-opacity=".42"/>` : '',
  ].join('');
}

const logo =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">` +
  `<defs>${gradient('sd-logo', cx, cy, R)}</defs>` +
  `<path d="${pick.d}" fill="#fff"/>${mark('sd-logo', cx, cy, R)}</svg>\n`;

// Tab icon: the mark alone, flat, in a slim white ring so it shows on dark tab bars.
const favicon =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">` +
  `<defs>${gradient('sd-tab', 256, 256, 222)}</defs>` +
  `<circle cx="256" cy="256" r="240" fill="#fff"/>${mark('sd-tab', 256, 256, 222, { fold: false })}</svg>\n`;

// Header symbol: the logo cropped to the pick.
const [x0, y0, x1, y1] = pick.box;
const vb = [Math.floor(x0), Math.floor(y0), Math.ceil(x1) - Math.floor(x0), Math.ceil(y1) - Math.floor(y0)];
const symbol =
  `<symbol id="i-logo" viewBox="${vb.join(' ')}">\n` +
  `        ${gradient('g-logo', cx, cy, R)}\n` +
  `        <path d="${pick.d}" fill="#fff" />\n` +
  mark('g-logo', cx, cy, R)
    .split('/>')
    .filter(Boolean)
    .map((p) => `        ${p} />\n`)
    .join('') +
  `      </symbol>`;

writeFileSync(join(root, 'public/logo.svg'), logo);
writeFileSync(join(root, 'public/favicon.svg'), favicon);
const html = readFileSync(join(root, 'index.html'), 'utf8');
const next = html.replace(/<symbol id="i-logo"[\s\S]*?<\/symbol>/, symbol);
if (next === html && !html.includes(symbol)) throw new Error('index.html has no #i-logo symbol to replace');
writeFileSync(join(root, 'index.html'), next);
console.log(`wrote logo.svg, favicon.svg and the header symbol (tilt ${TILT}°)`);
