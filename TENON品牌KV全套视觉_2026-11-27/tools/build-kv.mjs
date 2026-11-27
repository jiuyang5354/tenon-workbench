#!/usr/bin/env node
// Rebuilds the shipped KV files from the studio's KV-CORE block (04_交互展厅与实时导出台/index.html),
// so the live studio and the delivered SVG/PNG can never drift apart.
//
//   node tools/build-kv.mjs            # all posters
//   node tools/build-kv.mjs KV-01 KV-08
//
// Needs: network access to fonts.googleapis.com (fonts are subset + embedded into every SVG)
//        and a local Chrome or Edge (headless screenshot for PNGs). Set CHROME_PATH to override.

import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STUDIO = path.join(ROOT, '04_交互展厅与实时导出台', 'index.html');
const D01 = path.join(ROOT, '01_核心主视觉海报_瑞士建筑制图');
const D03 = path.join(ROOT, '03_全套延展KV全景展板');

// Google serves woff2 only to modern browser user agents.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

const TARGETS = {
  'KV-01': { w: 1920, h: 1080, svg: path.join(D01, 'KV-01_Hero_Landscape_Daylight_16x9.svg'), png: [[path.join(D01, 'KV-01_Hero_Landscape_Daylight_16x9_3840x2160.png'), 2]] },
  'KV-02': { w: 1920, h: 1080, svg: path.join(D01, 'KV-02_Hero_Landscape_Charcoal_16x9.svg'), png: [[path.join(D01, 'KV-02_Hero_Landscape_Charcoal_16x9_3840x2160.png'), 2]] },
  'KV-03': { w: 1200, h: 1600, svg: path.join(D01, 'KV-03_Master_Portrait_Daylight_3x4.svg'), png: [[path.join(D01, 'KV-03_Master_Portrait_Daylight_3x4_2400x3200.png'), 2]] },
  'KV-04': { w: 1200, h: 1600, svg: path.join(D01, 'KV-04_Master_Portrait_Charcoal_3x4.svg'), png: [[path.join(D01, 'KV-04_Master_Portrait_Charcoal_3x4_2400x3200.png'), 2]] },
  'KV-07': { w: 1800, h: 1350, static: true, svg: path.join(D03, 'KV-07_Brand_Kit_Overview_Board_3x3.svg'), png: [[path.join(D03, 'KV-07_Brand_Kit_Overview_Board_3x3_3600x2700.png'), 2]] },
  'KV-08': {
    w: 1280, h: 640, svg: path.join(D03, 'KV-08_GitHub_Social_Preview_2x1.svg'),
    png: [[path.join(D03, 'KV-08_GitHub_Social_Preview_2560x1280.png'), 2], [path.join(D03, 'KV-08_GitHub_Social_Preview_1280x640.png'), 1]],
  },
};

// Palette from KV_DESIGN_SYSTEM.md §2 plus the gradient stops it names. Anything else is reported.
const PALETTE = new Set(['#ECEFF2', '#F6F7F5', '#EFF3EF', '#DFE9E2', '#EEF2EE', '#DFE8E1', '#E2ECE5', '#FFFFFF', '#1D1F21',
  '#232528', '#2A2D31', '#111315', '#141618', '#F3F4F6', '#4E5562', '#9CA3AF', '#7E8694', '#68707D', '#EEFF82',
  '#1F7A4D', '#34A86C', '#6D9378', '#D5D9E0']);

async function loadCore() {
  const html = await readFile(STUDIO, 'utf8');
  const m = html.match(/\/\* KV-CORE:BEGIN \*\/([\s\S]*?)\/\* KV-CORE:END \*\//);
  if (!m) throw new Error('KV-CORE markers not found in studio index.html');
  return new Function(`${m[1]}\nreturn KV;`)();
}

// KV-07 is a hand-built board with an embedded photo; only its type tokens and fonts are normalised.
function normaliseKV07(svg) {
  return svg
    .replace(/^<\?xml[^>]*>\s*/, '')
    .replace(/<defs><style>@font-face[\s\S]*?<\/style>/, '<defs>') // idempotent: drop fonts embedded by a previous run
    .replace(/@import url\([^)]*\);\s*/g, '')
    .replace(/\.f-display \{[^}]*\}/, ".f-display { font-family: 'Space Grotesk', 'Plus Jakarta Sans', 'Noto Sans SC', sans-serif; font-weight: 700; letter-spacing: -0.03em; }")
    .replace(/\.f-mono \{[^}]*\}/, ".f-mono { font-family: 'JetBrains Mono', 'Cascadia Code', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei UI', monospace; font-variant-numeric: tabular-nums; }")
    .replace('DISPLAY -0.035EM', 'DISPLAY -0.03EM')
    .replace(/#23262A/gi, '#232528') // only off-palette fill on the board -> charcoal card token
    .replace('fill="#EEFF82" stroke="rgba(17,19,21,0.18)"', 'fill="#EEFF82" stroke="rgba(17,19,21,0.22)"'); // light-surface CTA edge rule
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  const hit = candidates.find((p) => existsSync(p));
  if (!hit) throw new Error('Chrome/Edge not found; set CHROME_PATH');
  return hit;
}

function run(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 120000 }, (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout)));
  });
}

function pngSize(buf) {
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

async function screenshot(chrome, profile, svgPath, pngPath, w, h, scale) {
  await run(chrome, [
    '--headless', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profile}`, `--window-size=${w},${h}`, `--force-device-scale-factor=${scale}`,
    '--virtual-time-budget=4000', '--default-background-color=00000000', `--screenshot=${pngPath}`,
    pathToFileURL(svgPath).href,
  ]);
  const size = pngSize(await readFile(pngPath));
  if (size.w !== w * scale || size.h !== h * scale) {
    throw new Error(`${path.basename(pngPath)} is ${size.w}×${size.h}, expected ${w * scale}×${h * scale}`);
  }
  return size;
}

function offPalette(svg) {
  const body = svg.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<image\b[^>]*>/g, '');
  return [...new Set((body.match(/#[0-9A-Fa-f]{6}\b/g) || []).map((c) => c.toUpperCase()))].filter((c) => !PALETTE.has(c));
}

async function main() {
  const wanted = process.argv.slice(2);
  const ids = wanted.length ? wanted : Object.keys(TARGETS);
  const KV = await loadCore();
  const chrome = findChrome();
  const profile = await mkdtemp(path.join(tmpdir(), 'tenon-kv-'));
  const fetchOpts = { headers: { 'User-Agent': UA } };
  try {
    for (const id of ids) {
      const t = TARGETS[id];
      if (!t) throw new Error(`Unknown target ${id}`);
      const raw = t.static
        ? normaliseKV07(await readFile(t.svg, 'utf8'))
        : KV.RENDER[id]({ ...KV.COPY_PRESETS.bilingual });
      const svg = `<?xml version="1.0" encoding="UTF-8"?>\n${await KV.embedFonts(raw, fetchOpts)}\n`;
      await writeFile(t.svg, svg, 'utf8');
      const stray = offPalette(raw);
      const shots = [];
      for (const [pngPath, scale] of t.png) {
        const s = await screenshot(chrome, profile, t.svg, pngPath, t.w, t.h, scale);
        shots.push(`${s.w}×${s.h}`);
      }
      console.log(`${id}  svg ${(svg.length / 1024).toFixed(0)} KB  png ${shots.join(', ')}${stray.length ? `  off-palette: ${stray.join(' ')}` : ''}`);
    }
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
