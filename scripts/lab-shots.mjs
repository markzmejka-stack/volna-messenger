import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const OUT = path.join(process.cwd(), 'screenshots', 'lab');
fs.mkdirSync(OUT, { recursive: true });

const THEMES = [
  { n: 0, id: 'aurora', name: 'Волна', note: 'текущая тема' },
  { n: 1, id: 'graphite', name: 'Графит', note: 'монохром, сигнальный оранжевый' },
  { n: 2, id: 'paper', name: 'Бумага', note: 'редакционный сериф, терракота' },
  { n: 3, id: 'terminal', name: 'Терминал', note: 'фосфор, моно, сетка' },
  { n: 4, id: 'sea', name: 'Море', note: 'глубина, соль, карта' },
  { n: 5, id: 'poster', name: 'Афиша', note: 'плакат, рамки, жёсткие тени' },
  { n: 6, id: 'brass', name: 'Латунь', note: 'уголь, золото, капитель' },
  { n: 7, id: 'minimal', name: 'Минимал', note: 'свет, воздух, волосяные линии' },
];

async function login(identifier) {
  const res = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, password: 'volna123' }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.status);
  return data;
}

const browser = await chromium.launch();

async function shotTheme(t) {
  /* --- auth --- */
  const authCtx = await browser.newContext({
    viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ru-RU',
  });
  await authCtx.addInitScript((theme) => localStorage.setItem('volna.theme', theme), t.id);
  const authPage = await authCtx.newPage();
  await authPage.goto(BASE + '/app', { waitUntil: 'networkidle' });
  await authPage.waitForSelector('#identInput');
  await authPage.waitForTimeout(350);
  await authPage.screenshot({ path: path.join(OUT, `${t.id}-auth.png`) });
  await authCtx.close();

  /* --- app --- */
  const me = await login('+79990000001');
  const ctx = await browser.newContext({
    viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ru-RU',
  });
  await ctx.addInitScript(([token, user, theme]) => {
    localStorage.setItem('volna.token', token);
    localStorage.setItem('volna.me', JSON.stringify(user));
    localStorage.setItem('volna.theme', theme);
    localStorage.setItem('volna.onboarded', '1');
  }, [me.token, me.user, t.id]);
  const page = await ctx.newPage();
  await page.goto(BASE + '/app', { waitUntil: 'networkidle' });
  await page.waitForSelector('#appScreen:not([hidden])');
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(OUT, `${t.id}-chats.png`) });

  const row = page.locator('.row', { hasText: 'Лиза' }).first();
  await row.waitFor({ timeout: 8000 });
  await row.click();
  await page.waitForSelector('#chatScreen.open');
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(OUT, `${t.id}-chat.png`) });
  await ctx.close();
  console.log(`  ${t.n}. ${t.name} — готово`);
}

for (const t of THEMES) await shotTheme(t);

/* ---------- сборка превью: три экрана + подпись ---------- */
const dataUrl = (file, mime) => `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
const compose = await browser.newPage({ viewport: { width: 1300, height: 1120 }, deviceScaleFactor: 1 });
for (const t of THEMES) {
  const files = ['auth', 'chats', 'chat'].map((k) => dataUrl(path.join(OUT, `${t.id}-${k}.png`), 'image/png'));
  await compose.setContent(`<html><body style="margin:0;background:#101013;font-family:Segoe UI,Arial,sans-serif;color:#f2f1ec">
    <div style="padding:40px 40px 0">
      <div style="display:flex;align-items:baseline;gap:14px">
        <div style="font-size:74px;font-weight:800;letter-spacing:-.05em;line-height:1;color:#6d6d76">${t.n}</div>
        <div>
          <div style="font-size:30px;font-weight:700;letter-spacing:-.02em">${t.name}</div>
          <div style="font-size:13px;color:#9a9aa4;margin-top:3px">${t.note}</div>
        </div>
        <div style="margin-left:auto;font-size:11px;letter-spacing:.22em;color:#6d6d76;text-transform:uppercase">Volna · style lab</div>
      </div>
      <div style="display:flex;gap:26px;margin-top:26px">
        ${['вход', 'чаты', 'переписка'].map((label, i) => `
          <div style="text-align:center">
            <img src="${files[i]}" style="width:376px;height:836px;object-fit:cover;border-radius:22px;box-shadow:0 30px 70px -30px rgba(0,0,0,.9);display:block" />
            <div style="margin-top:9px;font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#85858f">${label}</div>
          </div>`).join('')}
      </div>
    </div>
  </body></html>`);
  await compose.waitForTimeout(450);
  await compose.screenshot({ path: path.join(OUT, `style-${t.n}-${t.id}.png`) });
}

/* ---------- лист иконок ---------- */
const logos = ['graphite', 'paper', 'terminal', 'sea', 'poster', 'brass', 'minimal'];
const logoDir = path.join(process.cwd(), 'public', 'assets', 'themes');
await compose.setContent(`<html><body style="margin:0;background:#101013;font-family:Segoe UI,Arial,sans-serif;color:#f2f1ec">
  <div style="padding:56px 60px">
    <div style="font-size:11px;letter-spacing:.28em;text-transform:uppercase;color:#6d6d76">Volna · style lab</div>
    <div style="font-size:36px;font-weight:700;letter-spacing:-.03em;margin-top:8px">Иконки направлений</div>
    <div style="display:flex;gap:34px;margin-top:44px">
      ${logos.map((id, i) => `<div style="text-align:center">
        <div style="width:126px;height:126px;border-radius:26px;overflow:hidden;box-shadow:0 24px 50px -24px #000, 0 0 0 1px rgba(255,255,255,.06)">
          <img src="${dataUrl(path.join(logoDir, id + '.svg'), 'image/svg+xml')}" style="width:126px;height:126px;display:block" />
        </div>
        <div style="margin-top:14px;font-size:13px;font-weight:600">${i + 1}. ${THEMES[i + 1].name}</div>
      </div>`).join('')}
    </div>
  </div>
</body></html>`);
await compose.waitForTimeout(700);
await compose.screenshot({ path: path.join(OUT, 'icons.png') });

await browser.close();
console.log('готово:', OUT);
