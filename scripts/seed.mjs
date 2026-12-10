import fs from 'node:fs';

const BASE = process.env.BASE || 'http://localhost:8787';
const PASSWORD = 'volna123';

const demo = [
  { phone: '+79990000001', name: 'Маша Соколова', color: 'sunset', bio: 'Люблю волны, кофе и длинные голосовые' },
  { phone: '+79990000002', name: 'Артём Лебедев', color: 'ocean', bio: 'На связи с 9 до 21' },
  { phone: '+79990000003', name: 'Лиза Морозова', color: 'candy', bio: 'Дизайн, музыка, ночные звонки' },
];

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

const health = await fetch(BASE + '/api/health').then((r) => r.json()).catch(() => null);
if (!health?.ok) {
  console.error('Сервер не запущен. Сначала: npm start');
  process.exit(1);
}

for (const user of demo) {
  const req = await post('/api/auth/request-code', { identifier: user.phone });
  if (!req.res.ok) { console.log(`${user.phone}: ${req.data.error}`); continue; }
  const ver = await post('/api/auth/verify', { identifier: user.phone, code: req.data.devCode });
  if (!ver.res.ok) { console.log(`${user.phone}: ${ver.data.error}`); continue; }
  if (ver.data.isNew) {
    const reg = await post('/api/auth/complete', {
      signupToken: ver.data.signupToken,
      displayName: user.name,
      password: PASSWORD,
    });
    if (!reg.res.ok) { console.log(`${user.phone}: ${reg.data.error}`); continue; }
    const patch = await fetch(`${BASE}/api/me`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({ avatarColor: user.color, bio: user.bio }),
    });
    await patch.json().catch(() => null);
    console.log(`создан ${user.name} · ${user.phone} · пароль ${PASSWORD}`);
  } else {
    console.log(`уже существует ${user.name} · ${user.phone}`);
  }
}

console.log('\nГотово. Демо-аккаунты для проверки звонков:');
for (const u of demo) console.log(`  ${u.phone}  ${u.name}  (пароль ${PASSWORD})`);
