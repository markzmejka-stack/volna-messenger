import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const RES = path.join(ROOT, 'android', 'app', 'src', 'main', 'res');
const UI_FONT = "'Segoe UI', Roboto, Arial, sans-serif";

/* Минимальный знак: тонкая рамка, чёрная волна-галочка, воздух. */
const mark = (size, opts = {}) => {
  const stroke = opts.stroke || '#121212';
  const frame = opts.frame === false ? '' :
    `<rect x="25" y="25" width="142" height="142" fill="none" stroke="${stroke}" stroke-opacity=".14" stroke-width="2"/>`;
  return `
  <svg width="${size}" height="${size}" viewBox="0 0 192 192">
    ${frame}
    <path d="M62 70l34 62 34-62" fill="none" stroke="${stroke}" stroke-width="13" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M96 132v27" stroke="${stroke}" stroke-width="13" stroke-linecap="round" stroke-opacity=".28"/>
  </svg>`;
};

const fontCss = '';

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
let count = 0;

async function shot(html, w, h, file, transparent = false) {
  await page.setViewportSize({ width: w, height: h });
  await page.setContent(`<html><head><meta charset="utf-8"><style>${fontCss}
    html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}
    .wrap{width:100%;height:100%;display:grid;place-items:center}
  </style></head><body>${html}</body></html>`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(80);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file, omitBackground: transparent });
  count++;
}

function iconHTML(size, round) {
  const r = round ? '50%' : Math.round(size * 0.23);
  return `<div class="wrap" style="background:transparent">
    <div style="width:${size}px;height:${size}px;border-radius:${r}px;overflow:hidden;position:relative;
      background:#f6f6f4;box-shadow:inset 0 0 0 1px #e3e3de">
      <div style="position:absolute;inset:0;display:grid;place-items:center">${mark(size * 0.92)}</div>
    </div>
  </div>`;
}

const densities = {
  mdpi: { icon: 48, fg: 108, port: [480, 800], land: [800, 480] },
  hdpi: { icon: 72, fg: 162, port: [720, 1280], land: [1280, 720] },
  xhdpi: { icon: 96, fg: 216, port: [960, 1600], land: [1600, 960] },
  xxhdpi: { icon: 144, fg: 324, port: [1440, 2560], land: [2560, 1440] },
  xxxhdpi: { icon: 192, fg: 432, port: [1920, 2560], land: [2560, 1920] },
};

for (const [name, d] of Object.entries(densities)) {
  await shot(iconHTML(d.icon, false), d.icon, d.icon, path.join(RES, `mipmap-${name}`, 'ic_launcher.png'));
  await shot(iconHTML(d.icon, true), d.icon, d.icon, path.join(RES, `mipmap-${name}`, 'ic_launcher_round.png'));
  await shot(`<div class="wrap" style="background:transparent">${mark(d.fg * 0.74, { frame: false })}</div>`,
    d.fg, d.fg, path.join(RES, `mipmap-${name}`, 'ic_launcher_foreground.png'), true);

  const [pw, ph] = d.port;
  const [lw, lh] = d.land;
  const splash = (w, h) => `<div class="wrap" style="position:relative;overflow:hidden;background:#f6f6f4">
      <div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:${Math.round(w * 0.055)}px">
        <div>${mark(Math.min(w, h) * 0.3)}</div>
        <div style="font-family:'Segoe UI',Arial,sans-serif;font-weight:800;font-size:${Math.round(w * 0.08)}px;letter-spacing:${-Math.round(w * 0.003)}px;color:#121212">Volna</div>
        <div style="font-family:'Segoe UI',Arial,sans-serif;font-weight:600;font-size:${Math.round(w * 0.024)}px;letter-spacing:${Math.round(w * 0.012)}px;color:#8a8a84;text-transform:uppercase">тихий мессенджер</div>
      </div>
    </div>`;
  await shot(splash(pw, ph), pw, ph, path.join(RES, `drawable-port-${name}`, 'splash.png'));
  await shot(splash(lw, lh), lw, lh, path.join(RES, `drawable-land-${name}`, 'splash.png'));
}

await shot(iconHTML(1024, false), 1024, 1024, path.join(ROOT, 'public', 'assets', 'icon-1024.png'));
await shot(iconHTML(512, false), 512, 512, path.join(ROOT, 'public', 'assets', 'icon-512.png'));
await shot(iconHTML(192, false), 192, 192, path.join(ROOT, 'public', 'assets', 'icon-192.png'));

await browser.close();
console.log(`generated ${count} android assets`);

