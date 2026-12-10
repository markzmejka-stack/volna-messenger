import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const BASE = process.env.BASE || 'http://localhost:8787';
const OUT = path.join(process.cwd(), 'screenshots');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const consoleErrors = [];
function ok(name, detail = '') { results.push({ name, ok: true, detail }); console.log(`  ✅ ${name}${detail ? ' — ' + detail : ''}`); }
function fail(name, detail = '') { results.push({ name, ok: false, detail }); console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
async function check(name, fn) {
  try { const d = await fn(); ok(name, d || ''); }
  catch (e) { fail(name, String(e?.message || e).slice(0, 300)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let testIpCounter = Math.floor(Math.random() * 60000);
async function api(pathname, body) {
  testIpCounter = (testIpCounter + 1) % 65000;
  const res = await fetch(BASE + pathname, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.${1 + (testIpCounter % 250)}.${1 + (Math.floor(testIpCounter / 250) % 250)}.${1 + (testIpCounter % 250)}` }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${pathname}: ${data.error || res.status}`);
  return data;
}

async function createUser(name, identifier) {
  const req = await api('/api/auth/request-code', { identifier });
  const ver = await api('/api/auth/verify', { identifier, code: req.devCode });
  if (!ver.isNew) return ver;
  const reg = await api('/api/auth/complete', { signupToken: ver.signupToken, displayName: name, password: 'volna123' });
  return reg;
}

function watch(page, tag) {
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`[${tag}] ${m.text()}`); });
  page.on('pageerror', (e) => consoleErrors.push(`[${tag}] pageerror: ${e.message}`));
}

const browser = await chromium.launch({
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    '--autoplay-policy=no-user-gesture-required',
  ],
});

const suffix = String(Date.now()).slice(-9);
const phoneA = '+79' + suffix.slice(0, 9);
const phoneB = '+79' + String(Number(suffix) + 1111).slice(0, 9);
const userA = await createUser('Алексей Ветров', phoneA);
const userB = await createUser('Марина Ким', phoneB);
console.log(`users: A=${userA.user.displayName} ${phoneA}, B=${userB.user.displayName} ${phoneB}`);

async function contextFor(user) {
  const ctx = await browser.newContext({
    viewport: { width: 412, height: 915 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
    permissions: ['microphone'],
    locale: 'ru-RU',
  });
  await ctx.addInitScript(([token, me]) => {
    localStorage.setItem('volna.token', token);
    localStorage.setItem('volna.me', JSON.stringify(me));
    localStorage.setItem('volna.onboarded', '1');
  }, [user.token, user.user]);
  const page = await ctx.newPage();
  return { ctx, page };
}

const { ctx: ctxA, page: pageA } = await contextFor(userA);
const { ctx: ctxB, page: pageB } = await contextFor(userB);
watch(pageA, 'A'); watch(pageB, 'B');

/* ------------------------------- auth screen ------------------------------- */
const authCtx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ru-RU' });
const authPage = await authCtx.newPage();
await authPage.goto(BASE + '/app', { waitUntil: 'networkidle' });
await authPage.waitForSelector('#identInput');
await authPage.screenshot({ path: path.join(OUT, '01-auth.png') });
ok('auth screen renders', '01-auth.png');

await pageA.goto(BASE + '/app', { waitUntil: 'networkidle' });
await pageA.waitForSelector('#appScreen:not([hidden])');
await pageA.waitForTimeout(600);
await pageA.screenshot({ path: path.join(OUT, '02-chats.png') });

await check('welcome chat from Volna', async () => {
  const row = pageA.locator('.row', { hasText: 'Volna' }).first();
  await row.waitFor({ timeout: 5000 });
  return 'ok';
});

/* -------------------------------- people ---------------------------------- */
await check('search and create direct chat', async () => {
  await pageA.locator('[data-tab="people"]').click();
  await pageA.fill('#peopleSearch', phoneB);
  await pageA.waitForTimeout(700);
  const row = pageA.locator('.row', { hasText: 'Марина Ким' }).first();
  await row.waitFor({ timeout: 6000 });
  await pageA.screenshot({ path: path.join(OUT, '03-people.png') });
  await row.click();
  await pageA.waitForSelector('#chatScreen.open');
  await pageA.waitForTimeout(400);
  return 'chat opened';
});

await check('B receives new chat', async () => {
  await pageB.goto(BASE + '/app', { waitUntil: 'networkidle' });
  await pageB.waitForSelector('#appScreen:not([hidden])');
  const row = pageB.locator('.row', { hasText: 'Алексей' }).first();
  await row.waitFor({ timeout: 8000 });
  await row.click();
  await pageB.waitForSelector('#chatScreen.open');
  return 'ok';
});

/* ------------------------------- messaging -------------------------------- */
const msg1 = 'Привет! Это тест иммерсивного мессенджера 🌊';
await check('A sends message, B receives realtime', async () => {
  await pageA.fill('#msgInput', msg1);
  await pageA.click('#sendBtn');
  await pageB.locator('.bubble', { hasText: 'иммерсивного мессенджера' }).first().waitFor({ timeout: 8000 });
  return 'доставлено';
});

const msg2 = 'Получил! Звонки тоже проверим ⚡️';
await check('B replies, A receives', async () => {
  await pageB.fill('#msgInput', msg2);
  await pageB.click('#sendBtn');
  await pageA.locator('.bubble', { hasText: 'Звонки тоже проверим' }).first().waitFor({ timeout: 8000 });
  return 'ok';
});

await check('typing indicator appears', async () => {
  await pageB.fill('#msgInput', 'печатаю');
  await pageA.waitForFunction(() => document.querySelector('#chatStatus')?.textContent.includes('печатает'), null, { timeout: 5000 });
  await pageB.fill('#msgInput', '');
  return 'ok';
});

await check('read receipts update', async () => {
  await sleep(900);
  const count = await pageA.locator('.msg.own .txt-time svg use[href="#i-doublecheck"]').count();
  if (!count) throw new Error('нет двойных галочек');
  return 'двойные галочки';
});

await check('reaction via long-press sheet', async () => {
  const bubble = pageB.locator('.msg.own .bubble', { hasText: 'Звонки тоже проверим' }).first();
  await bubble.click({ button: 'right' });
  await pageB.waitForSelector('#sheetWrap:not([hidden])');
  await pageB.locator('#sheet [data-emoji]').first().click();
  await pageB.waitForTimeout(700);
  await pageA.locator('.reactions button', { hasText: '❤️' }).first().waitFor({ timeout: 6000 });
  return 'реакция синхронизирована';
});

await check('edit message', async () => {
  const bubble = pageA.locator('.msg.own .bubble', { hasText: 'иммерсивного' }).first();
  await bubble.click({ button: 'right' });
  await pageA.locator('#sheet [data-act="edit"]').click();
  await pageA.waitForSelector('#sheet textarea');
  await pageA.fill('#sheet textarea', 'Привет! Это тест отредактированного сообщения 🌊');
  await pageA.locator('#sheet [data-ok]').click();
  await pageB.locator('.bubble', { hasText: 'отредактированного' }).first().waitFor({ timeout: 6000 });
  return 'ok';
});

await check('image upload and delivery', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const file = path.join(os.tmpdir(), `volna-test-${Date.now()}.png`);
  fs.writeFileSync(file, png);
  await pageA.setInputFiles('#imageInput', file);
  await pageB.locator('.bubble img.photo').first().waitFor({ timeout: 10000 });
  return 'фото доставлено';
});

await check('voice message record + delivery', async () => {
  await pageA.locator('#micBtn').dispatchEvent('pointerdown');
  await sleep(1800);
  await pageA.locator('#micBtn').dispatchEvent('pointerup');
  await pageB.locator('.voice').first().waitFor({ timeout: 12000 });
  return 'голосовое доставлено';
});

await pageA.waitForTimeout(700);
await pageA.screenshot({ path: path.join(OUT, '04-chat.png') });

/* --------------------------------- call ---------------------------------- */
await check('outgoing call reaches B', async () => {
  await pageA.click('#chatCall');
  await pageA.waitForSelector('#callOverlay:not([hidden])');
  await pageB.waitForSelector('#callOverlay:not([hidden])', { timeout: 10000 });
  const tag = await pageB.locator('#callTag').textContent();
  if (!/Входящий/.test(tag)) throw new Error('у B нет входящего: ' + tag);
  return tag;
});

await check('B accepts, WebRTC connects, timer runs', async () => {
  await pageB.click('#acceptBtn');
  await pageA.waitForFunction(() => /^\d+:\d+$/.test(document.querySelector('#callStatus')?.textContent || ''), null, { timeout: 20000 });
  await pageB.waitForFunction(() => /^\d+:\d+$/.test(document.querySelector('#callStatus')?.textContent || ''), null, { timeout: 20000 });
  await sleep(2200);
  const t = await pageA.locator('#callStatus').textContent();
  if (t === '0:00') throw new Error('таймер не идёт');
  await pageB.screenshot({ path: path.join(OUT, '05-call.png') });
  return 'соединено, таймер ' + t;
});

await check('mute toggles', async () => {
  await pageA.click('#muteBtn');
  const cls = await pageA.locator('#muteBtn').getAttribute('class');
  if (!cls.includes('active')) throw new Error('mute не включился');
  await pageA.click('#muteBtn');
  return 'ok';
});

await check('hangup ends call and records call message', async () => {
  await pageA.click('#hangupBtn');
  await pageA.waitForFunction(() => document.querySelector('#callOverlay').hidden, null, { timeout: 6000 });
  await pageB.waitForFunction(() => document.querySelector('#callOverlay').hidden, null, { timeout: 6000 });
  await pageA.locator('.call-card').last().waitFor({ timeout: 6000 });
  return 'звонок завершён';
});

/* ------------------------------- settings --------------------------------- */
await check('settings screen renders', async () => {
  await pageA.click('#chatBack');
  await pageA.locator('[data-tab="settings"]').click();
  await pageA.waitForSelector('.profile-card');
  await pageA.screenshot({ path: path.join(OUT, '06-settings.png') });
  return 'ok';
});

await check('profile color change persists', async () => {
  await pageA.locator('[data-set="color"]').click();
  await pageA.waitForSelector('.color-grid');
  await pageA.screenshot({ path: path.join(OUT, '07-colors.png') });
  await pageA.locator('[data-color="sunset"]').click();
  await pageA.waitForTimeout(800);
  const me = await pageA.evaluate(() => JSON.parse(localStorage.getItem('volna.me')));
  if (me.avatarColor !== 'sunset') throw new Error('цвет не сохранился: ' + me.avatarColor);
  return 'ok';
});

await check('desktop layout renders in frame', async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1.5 });
  await ctx.addInitScript(([token, me]) => {
    localStorage.setItem('volna.token', token);
    localStorage.setItem('volna.me', JSON.stringify(me));
    localStorage.setItem('volna.onboarded', '1');
  }, [userA.token, userA.user]);
  const p = await ctx.newPage();
  watch(p, 'desktop');
  await p.goto(BASE + '/app', { waitUntil: 'networkidle' });
  await p.waitForSelector('#appScreen:not([hidden])');
  await p.locator('.row', { hasText: 'Марина' }).first().click();
  await p.waitForTimeout(900);
  await p.screenshot({ path: path.join(OUT, '08-desktop.png') });
  await ctx.close();
  return '08-desktop.png';
});

await check('native setup screen asks for server and connects', async () => {
  const nctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ru-RU' });
  await nctx.addInitScript(() => {
    window.Capacitor = { isNativePlatform: () => true };
    localStorage.removeItem('volna.server');
    localStorage.removeItem('volna.token');
    localStorage.setItem('volna.onboarded', '1');
  });
  const p = await nctx.newPage();
  await p.goto(BASE + '/app', { waitUntil: 'networkidle' });
  await p.waitForSelector('#srvInput', { timeout: 8000 });
  await p.fill('#srvInput', BASE);
  await p.click('#srvBtn');
  await p.waitForSelector('#identInput', { timeout: 10000 });
  await p.screenshot({ path: path.join(OUT, '09-native-setup.png') });
  await nctx.close();
  return 'подключение по адресу сервера';
});

/* -------------------------------- summary -------------------------------- */
await authCtx.close();
await ctxA.close();
await ctxB.close();
await browser.close();

const passed = results.filter((r) => r.ok).length;
console.log(`\n=== ${passed}/${results.length} checks passed ===`);
const report = { passed, total: results.length, results, consoleErrors };
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
if (consoleErrors.length) {
  console.log('\nconsole errors:');
  for (const e of consoleErrors) console.log('  •', e);
}
process.exit(passed === results.length && consoleErrors.length === 0 ? 0 : 1);
