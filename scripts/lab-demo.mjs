import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const TMP = path.join(process.cwd(), 'tmp-lab');
fs.mkdirSync(TMP, { recursive: true });

async function post(p, body, token) {
  const res = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${p}: ${data.error || res.status}`);
  return data;
}
async function get(p, token) {
  const res = await fetch(BASE + p, { headers: { Authorization: `Bearer ${token}` } });
  return res.json();
}
async function login(identifier) {
  return post('/api/auth/login', { identifier, password: 'volna123' });
}

/* «фотография» с моря — рисуем свет и воду в браузере */
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 640 }, deviceScaleFactor: 1 });
await page.setContent(`<html><body style="margin:0">
<div style="width:900px;height:640px;position:relative;overflow:hidden;
  background:linear-gradient(180deg,#1a2a4a 0%,#4a3f6b 24%,#c9716a 43%,#f0a06a 52%,#2b4d5c 53%,#0d2733 100%)">
  <div style="position:absolute;left:560px;top:250px;width:90px;height:90px;border-radius:50%;
    background:radial-gradient(circle,#ffe6b8,#ffc477 55%,#ff9d5c);filter:blur(1px);box-shadow:0 0 80px 30px rgba(255,190,120,.55)"></div>
  <div style="position:absolute;inset:52% 0 0 0;background:
    repeating-linear-gradient(180deg,rgba(255,255,255,.10) 0 1px,transparent 1px 9px);
    mask-image:linear-gradient(180deg,#000,transparent);-webkit-mask-image:linear-gradient(180deg,#000,transparent)"></div>
  <div style="position:absolute;left:0;right:0;top:340px;height:180px;background:
    radial-gradient(60% 100% at 30% 0%,rgba(255,196,130,.28),transparent 70%)"></div>
</div></body></html>`);
const photo = path.join(TMP, 'sea.jpg');
await page.screenshot({ path: photo, type: 'jpeg', quality: 82 });
await browser.close();

const artem = (await login('+79990000002')).user;
const liza = (await login('+79990000003')).user;
const mToken = (await login('+79990000001')).token;
const lToken = (await login('+79990000003')).token;

/* личный чат с Лизой */
const { chat } = await post('/api/chats', { userId: liza.id }, mToken);

/* загрузка фото */
const form = new FormData();
form.append('file', new Blob([fs.readFileSync(photo)], { type: 'image/jpeg' }), 'more.jpg');
const up = await fetch(BASE + '/api/upload', { method: 'POST', headers: { Authorization: `Bearer ${mToken}` }, body: form }).then((r) => r.json());

const existing = await get(`/api/chats/${chat.id}/messages`, mToken);
const hasPhoto = existing.messages.some((m) => m.kind === 'image');
if (hasPhoto) {
  console.log('фото уже есть — пропускаю');
} else {
  const m1 = await post(`/api/chats/${chat.id}/messages`, {
    kind: 'image',
    text: 'Вернулся с моря. Смотри, какой свет был вечером',
    attachment: { url: up.url, name: 'more.jpg', size: up.size, mime: up.mime },
  }, mToken);
  const m2 = await post(`/api/chats/${chat.id}/messages`, {
    text: 'Красота. Завидую по-белому 🌊', replyTo: m1.message.id,
  }, lToken);
  await post(`/api/messages/${m1.message.id}/reactions`, { emoji: '🔥' }, lToken);
  await post(`/api/chats/${chat.id}/messages`, {
    text: 'Давай в выходные выберемся? Позвоню вечером',
  }, mToken);
  await post(`/api/chats/${chat.id}/messages`, {
    text: 'Давай. Только не в семь — у меня созвон', replyTo: m2.message.id,
  }, lToken);
}

/* группа */
const chats = (await get('/api/chats', mToken)).chats;
if (!chats.some((c) => c.type === 'group' && c.title === 'Выходные')) {
  const group = await post('/api/chats/group', {
    title: 'Выходные', memberIds: [artem.id, liza.id],
  }, mToken);
  await post(`/api/chats/${group.chat.id}/messages`, { text: 'В субботу в 11 у причала, кто со мной?' }, mToken);
  await post(`/api/chats/${group.chat.id}/messages`, { text: 'Я в деле 🏄‍♀️' }, lToken);
}

console.log('демо-переписка готова');
