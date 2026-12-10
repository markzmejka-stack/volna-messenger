import WebSocket from 'ws';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const results = [];
const ok = (n, d = '') => { results.push([n, true]); console.log('  ✅', n, d ? '— ' + d : ''); };
const no = (n, d = '') => { results.push([n, false]); console.log('  ❌', n, d ? '— ' + d : ''); };

const res = await fetch(BASE + '/');
const csp = res.headers.get('content-security-policy') || '';
const headers = ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'cross-origin-opener-policy'];
headers.every((h) => res.headers.get(h)) && !csp.includes("script-src 'unsafe-inline'")
  ? ok('security headers + strict CSP') : no('security headers', csp);

const login = async (identifier, password) => {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, password }),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const auth = await login('+79990000001', 'volna123');
auth.status === 200 ? ok('demo login works') : no('demo login', String(auth.status));

const form = new FormData();
form.append('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: 'image/svg+xml' }), 'x.svg');
const svgRes = await fetch(BASE + '/api/upload', { method: 'POST', headers: { Authorization: `Bearer ${auth.data.token}` }, body: form });
svgRes.status === 400 ? ok('SVG upload rejected (anti-XSS)') : no('SVG upload rejected', String(svgRes.status));

const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const form2 = new FormData();
form2.append('file', new Blob([png], { type: 'image/png' }), 'p.png');
const pngRes = await fetch(BASE + '/api/upload', { method: 'POST', headers: { Authorization: `Bearer ${auth.data.token}` }, body: form2 });
const pngData = await pngRes.json();
if (pngRes.ok) {
  const file = await fetch(BASE + pngData.url);
  const c = file.headers.get('content-security-policy') || '';
  (file.ok && c.includes('sandbox')) ? ok('upload served with sandbox CSP') : no('upload headers', c);
} else no('png upload', String(pngRes.status));

const trav = await fetch(BASE + '/uploads/%2e%2e/%2e%2e/server/index.js');
const travText = await trav.text();
(!travText.includes('import express') && !travText.includes('SESSION_SECRET'))
  ? ok('path traversal blocked') : no('path traversal leaked source');
const dbRes = await fetch(BASE + '/data/volna.db');
const dbText = await dbRes.text();
(!dbText.startsWith('SQLite format')) ? ok('database not exposed over HTTP') : no('database exposed');

let blocked = false;
for (let i = 0; i < 12; i++) {
  const r = await login('+79990000009', 'wrong-pass');
  if (r.status === 429) { blocked = true; break; }
}
blocked ? ok('brute-force lockout after repeated failures') : no('brute-force lockout');

function tryWs(origin) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:8787/ws?token=${auth.data.token}`, { origin });
    const t = setTimeout(() => { ws.close(); resolve('timeout'); }, 4000);
    ws.on('open', () => { clearTimeout(t); ws.close(); resolve('open'); });
    ws.on('error', () => { clearTimeout(t); resolve('closed'); });
    ws.on('close', () => { clearTimeout(t); resolve('closed'); });
  });
}
const bad = await tryWs('https://evil.example');
const good = await tryWs(`http://127.0.0.1:8787`);
bad === 'closed' ? ok('WebSocket rejects foreign Origin') : no('WebSocket origin', bad);
good === 'open' ? ok('WebSocket accepts same Origin') : no('WebSocket same origin', good);

const passed = results.filter(([, v]) => v).length;
console.log(`\n=== ${passed}/${results.length} security checks passed ===`);
process.exit(passed === results.length ? 0 : 1);
