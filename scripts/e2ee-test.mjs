import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';

async function login(identifier) {
  const res = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, password: 'volna123' }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.status);
  return data;
}

const A = await login('+79990000001'); // Маша
const B = await login('+79990000002'); // Артём

const browser = await chromium.launch();
async function pageFor(user) {
  const ctx = await browser.newContext({
    viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ru-RU',
  });
  await ctx.addInitScript(([token, me]) => {
    localStorage.setItem('volna.token', token);
    localStorage.setItem('volna.me', JSON.stringify(me));
    localStorage.setItem('volna.onboarded', '1');
  }, [user.token, user.user]);
  const page = await ctx.newPage();
  await page.goto(BASE + '/app', { waitUntil: 'networkidle' });
  await page.waitForSelector('#appScreen:not([hidden])');
  return { ctx, page };
}

const pa = await pageFor(A);
const pb = await pageFor(B);
await pa.page.waitForTimeout(1800); // ключи публикуются в enterApp
await pa.page.reload({ waitUntil: 'networkidle' });
await pb.page.reload({ waitUntil: 'networkidle' });
await pa.page.waitForSelector('#appScreen:not([hidden])');
await pb.page.waitForSelector('#appScreen:not([hidden])');

const keyA = await pa.page.evaluate(() => !!localStorage.getItem(`volna.e2ee.id.${JSON.parse(localStorage.getItem('volna.me')).id}`));
const keyB = await pb.page.evaluate(() => !!localStorage.getItem(`volna.e2ee.id.${JSON.parse(localStorage.getItem('volna.me')).id}`));
console.log('ключи устройств созданы:', keyA, keyB);

await pa.page.locator('.row', { hasText: 'Артём' }).first().click();
await pb.page.locator('.row', { hasText: 'Маша' }).first().click();
await pa.page.waitForSelector('#chatScreen.open');
await pb.page.waitForSelector('#chatScreen.open');

const marker = 'секрет-' + Date.now();
await pa.page.fill('#msgInput', marker);
await pa.page.click('#sendBtn');

await pb.page.locator('.bubble', { hasText: marker }).first().waitFor({ timeout: 8000 });
console.log('B получил и расшифровал сообщение ✅');

/* что реально лежит на сервере */
const raw = await fetch(`${BASE}/api/chats/${(await (await fetch(`${BASE}/api/chats`, { headers: { Authorization: `Bearer ${B.token}` } })).json()).chats.find((c) => c.type === 'direct' && c.other?.id === A.user.id).id}/messages`, {
  headers: { Authorization: `Bearer ${B.token}` },
}).then((r) => r.json());
const stored = raw.messages.find((m) => m.enc === 'e2ee.v1' && m.text.startsWith('v1.'));
if (!stored) throw new Error('на сервере нет шифротекста');
if (stored.text.includes(marker)) throw new Error('сервер хранит открытый текст!');
console.log('на сервере хранится шифротекст:', stored.text.slice(0, 28) + '…');

/* редактирование шифрованного сообщения (правит автор — Маша) */
const ownBubble = pa.page.locator('.bubble', { hasText: marker }).first();
await ownBubble.click({ button: 'right' });
await pa.page.locator('#sheet [data-act="edit"]').click();
await pa.page.waitForSelector('#sheet textarea');
const marker2 = marker + '-правка';
await pa.page.fill('#sheet textarea', marker2);
await pa.page.locator('#sheet [data-ok]').click();
await pb.page.locator('.bubble', { hasText: marker2 }).first().waitFor({ timeout: 8000 });
console.log('редактирование шифрованного текста ✅');

/* ответ на шифрованное сообщение (отвечает Артём) */
await pb.page.locator('.bubble', { hasText: marker2 }).first().click({ button: 'right' });
await pb.page.locator('#sheet [data-act="reply"]').click();
await pb.page.fill('#msgInput', 'ответ на секрет');
await pb.page.click('#sendBtn');
await pa.page.locator('.bubble', { hasText: 'ответ на секрет' }).first().waitFor({ timeout: 8000 });
const quote = await pa.page.locator('.bubble', { hasText: 'ответ на секрет' }).first().locator('.reply-quote').innerText();
console.log('цитата ответа расшифрована:', JSON.stringify(quote.slice(0, 40)));

const preview = await pa.page.locator('.row', { hasText: 'Артём' }).first().innerText();
console.log('превью в списке чатов:', JSON.stringify(preview.split('\n').slice(-2).join(' | ')));

await pa.page.screenshot({ path: 'screenshots/lab/e2ee-chat.png' });
await browser.close();
console.log('E2EE OK');
