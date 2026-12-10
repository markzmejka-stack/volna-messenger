import express from 'express';
import http from 'node:http';
import tls from 'node:tls';
import net from 'node:net';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { WebSocketServer } from 'ws';
import { db, DATA_DIR, UPLOAD_DIR, now, tx } from './db.js';

const PORT = Number(process.env.PORT || 8787);
const DEV = process.env.NODE_ENV !== 'production';
const AVATAR_COLORS = ['aurora', 'sunset', 'ocean', 'violet', 'lime', 'candy', 'ember', 'mint'];

/* ----------------------------- secrets & tokens ---------------------------- */

const secretFile = path.join(DATA_DIR, 'secret.key');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(48).toString('hex'), { mode: 0o600 });
const SECRET = process.env.SESSION_SECRET || fs.readFileSync(secretFile, 'utf8').trim();

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function sign(payload) {
  const body = b64(payload);
  const mac = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}
function verify(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (mac.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.exp && payload.exp < now()) return null;
    return payload;
  } catch { return null; }
}
const authToken = (uid) => sign({ uid, exp: now() + 30 * 864e5 });
const signupToken = (pending, kind) => sign({ pending, kind, exp: now() + 20 * 60e3 });

/* ------------------------------ small helpers ----------------------------- */

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function checkPassword(password, stored) {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt') return false;
  const hash = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}

function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  else if (d.length === 10) d = '7' + d;
  if (d.length === 11 && d[0] === '7') return '+' + d;
  return null;
}
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(String(e || ''));
const normalizeIdentifier = (raw) => {
  const value = String(raw || '').trim();
  if (value.includes('@')) return validEmail(value) ? { kind: 'email', value: value.toLowerCase() } : null;
  const phone = normalizePhone(value);
  return phone ? { kind: 'phone', value: phone } : null;
};
const fmtPhone = (p) => p ? `+${p.slice(1, 2)} ${p.slice(2, 5)} ${p.slice(5, 8)}-${p.slice(8, 10)}-${p.slice(10, 12)}` : '';

function publicUser(u) {
  if (!u) return null;
  let publicKey = null;
  if (u.public_key) { try { publicKey = JSON.parse(u.public_key); } catch { publicKey = null; } }
  const sk = u.id ? db.prepare('SELECT key_id, public_key FROM secret_keys WHERE user_id = ?').get(u.id) : null;
  let secretPublicKey = null;
  if (sk?.public_key) { try { secretPublicKey = JSON.parse(sk.public_key); } catch { secretPublicKey = null; } }
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    phone: u.phone,
    email: u.email,
    avatarColor: u.avatar_color,
    bio: u.bio,
    lastSeen: u.hide_last_seen ? 0 : u.last_seen,
    /* открытый ключ E2EE (приватный никогда не покидает устройство) */
    publicKey,
    secretPublicKey,
    secretKeyId: sk?.key_id || null,
    avatarIcon: u.avatar_icon || null,
    hideOnline: !!u.hide_online,
    hideLastSeen: !!u.hide_last_seen,
    hideTyping: !!u.hide_typing,
    hideRead: !!u.hide_read,
  };
}

const getUser = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
const findByIdentifier = (kind, value) =>
  db.prepare(`SELECT * FROM users WHERE ${kind === 'phone' ? 'phone' : 'email'} = ?`).get(value);
const byUsername = (u) => db.prepare('SELECT * FROM users WHERE lower(username) = lower(?)').get(u);

const SUPPORT_TEXT = `Привет! Это Volna — твой иммерсивный мессенджер. 🌊

• Найди друзей по номеру телефона, e-mail или @нику
• Звони бесплатно прямо из чата — кнопка с трубкой сверху
• Отправляй фото, файлы и голосовые сообщения
• Удерживай сообщение, чтобы ответить, поставить реакцию или удалить

Начни с вкладки «Люди» внизу.`;

function ensureSupport() {
  let u = byUsername('volna');
  if (!u) {
    const ts = now();
    const info = db.prepare(`INSERT INTO users (username, display_name, password_hash, avatar_color, bio, last_seen, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run('volna', 'Volna', null, 'ocean', 'Официальный аккаунт сервиса', ts, ts);
    u = getUser(Number(info.lastInsertRowid));
  }
  return u;
}

function createDirectChat(userA, userB, ts = now()) {
  const info = db.prepare('INSERT INTO chats (type, created_by, created_at, last_message_at) VALUES (?, ?, ?, ?)')
    .run('direct', userA, ts, ts);
  const id = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)').run(id, userA, ts);
  db.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)').run(id, userB, ts);
  return id;
}

function uniqueUsername(base) {
  const TRANSLIT = { а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'e',ж:'zh',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'h',ц:'c',ч:'ch',ш:'sh',щ:'sch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya' };
  const latin = String(base || '').toLowerCase().split('').map((ch) => TRANSLIT[ch] ?? ch).join('');
  let root = latin.replace(/[^a-z0-9_ ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 20);
  if (root.length < 3) root = `volna_${crypto.randomInt(100, 999)}`;
  let candidate = root;
  let i = 1;
  while (byUsername(candidate)) candidate = `${root}${i++}`;
  return candidate;
}

const memberIds = (chatId) => db.prepare('SELECT user_id FROM chat_members WHERE chat_id = ?').all(chatId).map((r) => r.user_id);
const isMember = (chatId, userId) => !!db.prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?').get(chatId, userId);

function reactionsFor(messageId, viewerId) {
  const rows = db.prepare('SELECT emoji, user_id FROM reactions WHERE message_id = ?').all(messageId);
  const map = new Map();
  for (const r of rows) {
    const entry = map.get(r.emoji) || { emoji: r.emoji, count: 0, mine: false };
    entry.count += 1;
    if (r.user_id === viewerId) entry.mine = true;
    map.set(r.emoji, entry);
  }
  return [...map.values()];
}

function publicMessage(row, viewerId) {
  if (!row) return null;
  const sender = getUser(row.sender_id);
  return {
    id: row.id,
    chatId: row.chat_id,
    senderId: row.sender_id,
    sender: sender ? { id: sender.id, displayName: sender.display_name, avatarColor: sender.avatar_color } : null,
    kind: row.kind,
    text: row.deleted_at ? '' : row.text,
    attachment: row.deleted_at ? null : (row.attachment ? JSON.parse(row.attachment) : null),
    replyTo: row.reply_to,
    editedAt: row.edited_at,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    enc: row.enc || null,
    reactions: row.deleted_at ? [] : reactionsFor(row.id, viewerId),
  };
}

function previewText(row) {
  if (row.deleted_at) return 'Сообщение удалено';
  if (row.enc) return '🔒 Зашифрованное сообщение';
  return (row.text || (row.kind === 'image' ? 'Фото' : row.kind === 'voice' ? 'Голосовое сообщение' : 'Вложение')).slice(0, 160);
}

function replyPreview(replyId, viewerId) {
  if (!replyId) return null;
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(replyId);
  if (!row) return null;
  return {
    id: row.id,
    text: previewText(row),
    senderName: getUser(row.sender_id)?.display_name || '—',
  };
}

function chatSummary(chatId, viewerId) {
  const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);
  if (!chat) return null;
  const members = db.prepare(`
    SELECT u.*, m.last_read_id, m.role FROM chat_members m JOIN users u ON u.id = m.user_id
    WHERE m.chat_id = ?`).all(chatId);
  const me = members.find((m) => m.id === viewerId);
  const isDirectLike = chat.type === 'direct' || chat.type === 'secret';
  const other = isDirectLike ? members.find((m) => m.id !== viewerId) : null;
  const sc = chat.type === 'secret' ? secretChatInfo(chatId) : null;
  const last = db.prepare('SELECT * FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1').get(chatId);
  const unread = db.prepare(`
    SELECT COUNT(*) AS c FROM messages
    WHERE chat_id = ? AND id > ? AND sender_id != ? AND deleted_at IS NULL`).get(chatId, me?.last_read_id || 0, viewerId).c;
  return {
    id: chat.id,
    type: chat.type,
    title: (chat.type === 'group' || chat.type === 'channel') ? chat.title : other?.display_name || 'Чат',
    avatarColor: chat.type === 'group' || chat.type === 'channel' ? (chat.avatar_color || 'violet') : (other?.avatar_color || 'aurora'),
    other: other ? publicUser(other) : null,
    secretState: sc?.state || null,
    secretRequestedBy: sc?.requested_by || null,
    myRole: me?.role || null,
    memberCount: members.length,
    unread,
    lastReadId: me?.last_read_id || 0,
    peerReadId: other?.hide_read ? 0 : (other?.last_read_id || 0),
    lastMessage: last ? publicMessage(last, viewerId) : null,
    lastMessageAt: last ? last.created_at : chat.created_at,
    createdAt: chat.created_at,
  };
}

function userChatIds(userId) {
  return db.prepare('SELECT chat_id FROM chat_members WHERE user_id = ?').all(userId).map((r) => r.chat_id);
}

/* ---------------------------------- realtime ------------------------------- */

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
/** @type {Map<number, Set<import('ws').WebSocket>>} */
const sockets = new Map();

function sendTo(userId, payload) {
  const set = sockets.get(userId);
  if (!set) return false;
  const data = JSON.stringify(payload);
  for (const ws of set) if (ws.readyState === ws.OPEN) ws.send(data);
  return set.size > 0;
}
function broadcastToChat(chatId, payload, exceptUserId = null) {
  for (const uid of memberIds(chatId)) if (uid !== exceptUserId) sendTo(uid, payload);
}
function broadcastPresence(userId, online) {
  const user = getUser(userId);
  if (!user) return;
  const chatIds = userChatIds(userId);
  const notified = new Set();
  for (const chatId of chatIds) {
    for (const uid of memberIds(chatId)) {
      if (uid === userId || notified.has(uid)) continue;
      notified.add(uid);
      sendTo(uid, {
        type: 'presence', userId,
        online: user.hide_online ? false : online,
        lastSeen: user.hide_last_seen ? 0 : user.last_seen,
      });
    }
  }
}

function addMessage({ chatId, senderId, kind = 'text', text = '', attachment = null, replyTo = null, enc = null }) {
  const ts = now();
  const info = db.prepare(`
    INSERT INTO messages (chat_id, sender_id, kind, text, attachment, reply_to, enc, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(chatId, senderId, kind, String(text).slice(0, 12000), attachment ? JSON.stringify(attachment) : null, replyTo || null, enc, ts);
  const id = Number(info.lastInsertRowid);
  db.prepare('UPDATE chats SET last_message_at = ? WHERE id = ?').run(ts, chatId);
  db.prepare('UPDATE chat_members SET last_read_id = ? WHERE chat_id = ? AND user_id = ?').run(id, chatId, senderId);
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  const ids = memberIds(chatId);
  for (const uid of ids) {
    sendTo(uid, { type: 'message:new', message: { ...publicMessage(row, uid), reply: replyPreview(row.reply_to, uid) }, chat: chatSummary(chatId, uid) });
  }
  return row;
}

function onlineUsers() {
  return [...sockets.keys()].filter((id) => !getUser(id)?.hide_online);
}

/* ------------------------------- call signaling ---------------------------- */

const CALL_TIMEOUT = 45e3;
const activeCalls = new Map();

function callPublic(c) {
  return {
    id: c.id, chatId: c.chat_id, callerId: c.caller_id, calleeId: c.callee_id,
    status: c.status, startedAt: c.started_at,
  };
}

function finishCall(callId, status, reason) {
  const c = activeCalls.get(callId) || db.prepare('SELECT * FROM calls WHERE id = ?').get(callId);
  if (!c || !['ringing', 'active'].includes(c.status)) return;
  const endedAt = now();
  const duration = c.status === 'active' ? Math.max(1, Math.round((endedAt - c.started_at) / 1000)) : 0;
  db.prepare('UPDATE calls SET status = ?, ended_at = ?, duration = ? WHERE id = ?').run(status, endedAt, duration, callId);
  activeCalls.delete(callId);
  db.exec(`UPDATE chats SET last_message_at = ${Math.round(endedAt)} WHERE id = ${Number(c.chat_id)}`);
  const old = db.prepare('SELECT status FROM calls WHERE id = ?').get(callId);
  if (!old) return;
  const msg = addMessage({
    chatId: c.chat_id,
    senderId: c.caller_id,
    kind: 'call',
    text: '',
    attachment: {
      duration: status === 'ended' ? duration : 0,
      status,
      outcome: reason || status,
      video: false,
    },
  });
  for (const uid of memberIds(c.chat_id)) {
    sendTo(uid, { type: 'call:finished', callId, status, duration, reason: reason || status, messageId: msg.id });
  }
}

/* ---------------------------------- app ------------------------------------ */

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "media-src 'self' blob: https: http:",
  "font-src 'self'",
  "connect-src 'self' https: wss: http: ws:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

const ALLOWED_ORIGINS = new Set(
  String(process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
);

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // нативные запросы / curl
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (origin === 'https://localhost' || origin === 'http://localhost' || origin === 'capacitor://localhost') return true;
  const host = req.headers.host;
  return origin === `https://${host}` || origin === `http://${host}`;
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && originAllowed(req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self)');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP);
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* общий лимит запросов с одного IP */
const ipBuckets = new Map();
function allowIp(ip, limit = 600, windowMs = 60e3) {
  const cur = ipBuckets.get(ip);
  const ts = now();
  if (!cur || ts - cur.start > windowMs) { ipBuckets.set(ip, { start: ts, n: 1 }); return true; }
  cur.n += 1;
  if (ipBuckets.size > 10000) for (const [k, v] of ipBuckets) if (ts - v.start > windowMs * 3) ipBuckets.delete(k);
  return cur.n <= limit;
}
app.use('/api', (req, res, next) => {
  if (!allowIp(req.ip || req.socket.remoteAddress || 'unknown')) {
    return res.status(429).json({ error: 'Слишком много запросов, подождите минуту' });
  }
  next();
});


function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const payload = verify(token);
  const user = payload?.uid ? getUser(payload.uid) : null;
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  req.user = user;
  next();
}

const buckets = new Map();
function rateLimit(key, ms) {
  const last = buckets.get(key) || 0;
  if (now() - last < ms) return false;
  buckets.set(key, now());
  if (buckets.size > 5000) for (const [k, v] of buckets) if (now() - v > 36e5) buckets.delete(k);
  return true;
}

/* --------------------------- почта: коды подтверждения --------------------------- */

const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = Number(process.env.SMTP_PORT || (SMTP_HOST ? 465 : 25));
const SMTP_USER = process.env.SMTP_USER || process.env.GMAIL_USER || '';
const SMTP_PASSWORD = process.env.SMTP_APP_PASSWORD || process.env.GMAIL_APP_PASSWORD || process.env.SMTP_PASS || '';
const SMTP_SECURE = String(process.env.SMTP_SECURE || 'true') !== 'false';
const SMTP_AUTH_NONE = String(process.env.SMTP_AUTH || '').toLowerCase() === 'none' || process.env.SMTP_NO_AUTH === '1';
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER || 'volna@laptop-1007.alwaysdata.net';
const BREVO_API_KEY = process.env.BREVO_API_KEY || process.env.SENDINBLUE_API_KEY || '';

function b64utf8(s) { return Buffer.from(String(s), 'utf8').toString('base64'); }
function b64Wrap76(s) { return String(s).replace(/.{76}/g, '$&\r\n').replace(/\r\n$/, ''); }
function encodedWord(s) { return `=?UTF-8?B?${b64utf8(s)}?=`; }
function sanitizeHeader(s) { return String(s ?? '').replace(/[\r\n]+/g, ' ').trim(); }

function renderVerificationEmailHtml(code) {
  const safeCode = String(code).replace(/\D/g, '').slice(0, 6);
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Код подтверждения Volna</title></head>
<body style="margin:0;background:#0B1416;color:#f1f6f4;font-family:Inter,Roboto,Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0B1416;padding:32px 12px"><tr><td align="center">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:460px;background:#101E21;border:1px solid rgba(255,255,255,.10);border-radius:18px;padding:28px">
      <tr><td style="padding-bottom:18px"><span style="display:inline-block;width:34px;height:34px;border-radius:50%;background:#00A896;vertical-align:middle"></span><span style="font-size:20px;font-weight:800;letter-spacing:-.02em;margin-left:10px;vertical-align:middle">Volna</span></td></tr>
      <tr><td style="font-size:22px;font-weight:800;padding-bottom:8px">Ваш код подтверждения</td></tr>
      <tr><td style="color:#8b9b98;font-size:14px;line-height:1.55;padding-bottom:22px">Введите код ниже, чтобы войти в Volna. Код действует <b>10 минут</b>.</td></tr>
      <tr><td align="center" style="padding:18px;margin:0;background:#0B1416;border:1px solid rgba(0,196,180,.35);border-radius:14px;font-size:34px;letter-spacing:.22em;font-weight:800;color:#00C4B4;font-family:'IBM Plex Mono',Menlo,Consolas,monospace">${safeCode}</td></tr>
      <tr><td style="color:#8b9b98;font-size:12.5px;line-height:1.55;padding-top:22px">Если вы не запрашивали вход, просто проигнорируйте это письмо. Никогда не передавайте код никому. Остерегайтесь ссылок и вложений в письмах, просящих этот код.</td></tr>
      <tr><td style="color:#657572;font-size:11px;padding-top:18px;border-top:1px solid rgba(255,255,255,.08)">Volna · безопасность аккаунта · письмо отправлено автоматически</td></tr>
    </table>
  </td></tr></table>
</body></html>`;
}

/* Brevo Free (300 emails/day) over HTTPS API — best for Render Free where outbound SMTP is blocked. */
async function sendViaBrevo(to, subject, text, html) {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'api-key': BREVO_API_KEY },
    body: JSON.stringify({
      sender: { name: 'Volna', email: sanitizeHeader(SMTP_FROM) },
      to: [{ email: sanitizeHeader(to) }],
      subject,
      textContent: text,
      htmlContent: html,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Brevo ${res.status}: ${data.message || data.code || 'send failed'}`.slice(0, 300));
}

async function sendVerificationEmail(to, code) {
  const subject = 'Код подтверждения Volna';
  const plain = [
    `Ваш код подтверждения Volna: ${code}`,
    '',
    'Код действует 10 минут. Если вы не запрашивали вход, просто проигнорируйте это письмо.',
    'Никогда не передавайте код никому.',
    '',
  ].join('\n');
  const html = renderVerificationEmailHtml(code);

  if (BREVO_API_KEY) { await sendViaBrevo(to, subject, plain, html); return; }

  const boundary = `=_Volna_${crypto.randomBytes(12).toString('hex')}`;
  const messageId = `<${crypto.randomUUID()}@volna.local>`;
  const message = [
    `From: Volna <${sanitizeHeader(SMTP_FROM)}>`,
    `To: ${sanitizeHeader(to)}`,
    `Subject: ${encodedWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64Wrap76(b64utf8(plain)),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64Wrap76(b64utf8(html)),
    `--${boundary}--`,
  ].join('\r\n');

  if (SMTP_HOST) {
    if (!SMTP_AUTH_NONE && (!SMTP_USER || !SMTP_PASSWORD)) throw new Error('SMTP_HOST задан, но GMAIL_USER/SMTP_USER или GMAIL_APP_PASSWORD/SMTP_APP_PASSWORD не заданы');
    if (SMTP_SECURE) {
      await sendSmtpSmtps(message, SMTP_FROM, to, {
        host: SMTP_HOST, port: SMTP_PORT, user: SMTP_USER, password: SMTP_PASSWORD, secure: SMTP_SECURE, authNone: SMTP_AUTH_NONE,
      });
    } else {
      await sendSmtpPlain(message, SMTP_FROM, to, {
        host: SMTP_HOST, port: SMTP_PORT || 25, authNone: SMTP_AUTH_NONE, user: SMTP_USER, password: SMTP_PASSWORD,
      });
    }
  } else {
    await sendViaMsmtp(message, SMTP_FROM);
  }
}

function sendViaMsmtp(message, fromAddress) {
  return new Promise((resolve, reject) => {
    let ps;
    try {
      ps = spawn('msmtp', ['-t', '-f', fromAddress, '--'], { stdio: ['pipe', 'ignore', 'pipe'] });
    } catch (err) { reject(err); return; }
    let errText = '';
    ps.stderr?.on('data', (d) => { errText += d.toString('utf8'); });
    ps.on('error', reject);
    ps.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error((errText || `msmtp exit ${code}`).trim()));
    });
    ps.stdin.on('error', () => {}); // защита от EPIPE
    ps.stdin.write(message);
    ps.stdin.end();
  });
}

/* Plain SMTP relay (port 25, optional auth). Used by alwaysdata SMTP relays / no-auth free relays. */
function sendSmtpPlain(message, fromAddress, toAddress, opts) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(opts.port || 25, opts.host);
    socket.setTimeout(20000, () => { socket.destroy(new Error('SMTP timeout')); });
    let buffer = ''; let pending = []; let failed = false;
    function fail(err) { if (failed) return; failed = true; try { socket.destroy(); } catch {} for (const p of pending) p.reject(err); pending = []; reject(err); }
    socket.on('error', fail);
    socket.on('data', (d) => { buffer += d.toString('utf8'); flush(); });
    socket.on('close', () => { if (!failed) fail(new Error('SMTP connection closed')); });
    function extractReply() {
      const re = /(?:^|\r\n)(\d{3}) ([^\r\n]*)\r\n/;
      const m = buffer.match(re); if (!m) return null;
      const lead = m[0].startsWith('\r\n') ? 2 : 0;
      const consumed = m.index + lead + (m[0].length - lead);
      return { code: Number(m[1]), text: m[2], rest: buffer.slice(consumed) };
    }
    function flush() { let r; while ((r = extractReply())) { buffer = r.rest; const p = pending.shift(); if (p) p.resolve(r); } }
    function readReply() { return new Promise((res, rej) => pending.push({ resolve: res, reject: rej })); }
    async function expect(command, codes, sensitive = false) { if (command !== null) socket.write(command + '\r\n'); const reply = await readReply(); if (!codes.includes(reply.code)) throw new Error(`SMTP ${reply.code}: ${reply.text}${sensitive ? '' : ` (${command || 'greeting'})`}`); return reply; }
    (async () => {
      await expect(null, [220]);
      await expect(`EHLO ${sanitizeHeader(opts.host || 'volna.local').replace(/\s+/g, '-')}`, [250]);
      if (!opts.authNone) {
        const auth = Buffer.from(`\u0000${opts.user || ''}\u0000${opts.password || ''}`).toString('base64');
        await expect(`AUTH PLAIN ${auth}`, [235], true);
      }
      await expect(`MAIL FROM:<${sanitizeHeader(fromAddress)}>`, [250]);
      await expect(`RCPT TO:<${sanitizeHeader(toAddress)}>`, [250, 251]);
      await expect('DATA', [354]);
      const normalized = message.replace(/\r?\n/g, '\r\n').replace(/\r\n$/, '');
      const dotStuffed = normalized.split('\r\n').map((line) => (line.startsWith('.') ? '.' + line : line)).join('\r\n');
      socket.write(dotStuffed + '\r\n.\r\n');
      const dataReply = await readReply();
      if (![250].includes(dataReply.code)) throw new Error(`SMTP ${dataReply.code}: ${dataReply.text}`);
      await expect('QUIT', [221, 250]).catch(() => {});
      failed = true; socket.end(); resolve();
    })().catch(fail);
  });
}

/* Минимальный SMTPS-клиент (TLS 465) без внешних зависимостей: Gmail App Password. */
function sendSmtpSmtps(message, fromAddress, toAddress, opts) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(opts.port || 465, opts.host, { servername: opts.host, rejectUnauthorized: true });
    socket.setTimeout(20000, () => { socket.destroy(new Error('SMTP timeout')); });

    let buffer = '';
    let pending = [];
    let failed = false;

    function fail(err) { if (failed) return; failed = true; try { socket.destroy(); } catch {} for (const p of pending) p.reject(err); pending = []; reject(err); }
    socket.on('error', fail);
    socket.on('data', (d) => { buffer += d.toString('utf8'); flush(); });
    socket.on('close', () => { if (!failed) fail(new Error('SMTP connection closed')); });

    function extractReply() {
      const re = /(?:^|\r\n)(\d{3}) ([^\r\n]*)\r\n/;
      const m = buffer.match(re);
      if (!m) return null;
      const lead = m[0].startsWith('\r\n') ? 2 : 0;
      const consumed = m.index + lead + (m[0].length - lead);
      const reply = { code: Number(m[1]), text: m[2], rest: buffer.slice(consumed) };
      return reply;
    }
    function flush() {
      let reply;
      while ((reply = extractReply())) { buffer = reply.rest; const p = pending.shift(); if (p) p.resolve(reply); }
    }
    function readReply() { return new Promise((res, rej) => pending.push({ resolve: res, reject: rej })); }
    async function expect(command, codes, sensitive = false) {
      if (command !== null) socket.write(command + '\r\n');
      const reply = await readReply();
      if (!codes.includes(reply.code)) throw new Error(`SMTP ${reply.code}: ${reply.text}${sensitive ? '' : ` (${command || 'greeting'})`}`);
      return reply;
    }

    (async () => {
      await expect(null, [220]);
      await expect(`EHLO ${sanitizeHeader(opts.host || 'volna.local').replace(/\s+/g, '-')}`, [250]);
      const auth = Buffer.from(`\u0000${opts.user}\u0000${opts.password}`).toString('base64');
      await expect(`AUTH PLAIN ${auth}`, [235], true);
      await expect(`MAIL FROM:<${sanitizeHeader(fromAddress)}>`, [250]);
      await expect(`RCPT TO:<${sanitizeHeader(toAddress)}>`, [250, 251]);
      await expect('DATA', [354]);
      const normalized = message.replace(/\r?\n/g, '\r\n').replace(/\r\n$/, '');
      const dotStuffed = normalized.split('\r\n').map((line) => (line.startsWith('.') ? '.' + line : line)).join('\r\n');
      socket.write(dotStuffed + '\r\n.\r\n');
      const dataReply = await readReply();
      if (![250].includes(dataReply.code)) throw new Error(`SMTP ${dataReply.code}: ${dataReply.text}`);
      await expect('QUIT', [221, 250]).catch(() => {});
      failed = true; // suppress close error
      socket.end();
      resolve();
    })().catch(fail);
  });
}

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'volna', time: now() }));

/* ---- auth ---- */

app.post('/api/auth/request-code', async (req, res) => {
  const ident = normalizeIdentifier(req.body?.identifier);
  if (!ident) return res.status(400).json({ error: 'Введите российский номер (+7…) или e-mail' });
  if (!rateLimit(`code:${ident.value}`, 60e3)) return res.status(429).json({ error: 'Код уже отправлен, подождите минуту' });
  if (!rateLimit(`code-ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`, 60e3)) return res.status(429).json({ error: 'Слишком много запросов. Подождите минуту' });
  const existing = findByIdentifier(ident.kind, ident.value);
  const code = String(crypto.randomInt(100000, 999999));
  db.prepare(`
    INSERT INTO codes (identifier, code, expires_at, attempts) VALUES (?, ?, ?, 0)
    ON CONFLICT(identifier) DO UPDATE SET code = excluded.code, expires_at = excluded.expires_at, attempts = 0`)
    .run(ident.value, code, now() + 10 * 60e3);
  // Коды не пишем в логи; в dev они возвращаются клиенту, в production отправляются письмом.
  // Подробности отправки — без кода и содержимого.

  if (DEV) {
    // В dev-режиме код возвращается клиенту для тестов.
    return res.json({ ok: true, exists: !!existing, kind: ident.kind, devCode: code });
  }

  if (ident.kind === 'email') {
    try {
      await sendVerificationEmail(ident.value, code);
    } catch (err) {
      console.error(`[volna] email send failed for ${ident.value}:`, err?.message || err);
      db.prepare('DELETE FROM codes WHERE identifier = ?').run(ident.value);
      return res.status(502).json({ error: 'Не удалось отправить письмо с кодом. Попробуйте ещё раз или выберите другой e-mail.' });
    }
    return res.json({ ok: true, exists: !!existing, kind: ident.kind });
  }

  // Отправка SMS не подключена: честно сообщаем вместо фиктивного пилота.
  db.prepare('DELETE FROM codes WHERE identifier = ?').run(ident.value);
  return res.status(503).json({ error: 'Отправка SMS не подключена. Используйте e-mail.' });
});

app.post('/api/auth/verify', (req, res) => {
  const ident = normalizeIdentifier(req.body?.identifier);
  const code = String(req.body?.code || '').trim();
  if (!ident) return res.status(400).json({ error: 'Некорректный номер или e-mail' });
  const row = db.prepare('SELECT * FROM codes WHERE identifier = ?').get(ident.value);
  if (!row || row.expires_at < now()) return res.status(400).json({ error: 'Код истёк, запросите новый' });
  if (row.attempts >= 5) return res.status(429).json({ error: 'Слишком много попыток' });
  const master = DEV && code === '000000';
  if (row.code !== code && !master) {
    db.prepare('UPDATE codes SET attempts = attempts + 1 WHERE identifier = ?').run(ident.value);
    return res.status(400).json({ error: 'Неверный код' });
  }
  db.prepare('DELETE FROM codes WHERE identifier = ?').run(ident.value);
  const existing = findByIdentifier(ident.kind, ident.value);
  if (existing) {
    db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(now(), existing.id);
    return res.json({ ok: true, isNew: false, token: authToken(existing.id), user: publicUser(getUser(existing.id)) });
  }
  return res.json({ ok: true, isNew: true, signupToken: signupToken(ident.value, ident.kind), identifier: ident.value, kind: ident.kind });
});

app.post('/api/auth/complete', (req, res) => {
  const payload = verify(req.body?.signupToken);
  if (!payload?.pending) return res.status(400).json({ error: 'Регистрация устарела, начните заново' });
  const displayName = String(req.body?.displayName || '').trim().slice(0, 40);
  const password = String(req.body?.password || '');
  if (displayName.length < 2) return res.status(400).json({ error: 'Имя должно быть не короче 2 символов' });
  if (password.length < 6) return res.status(400).json({ error: 'Пароль должен быть не короче 6 символов' });
  if (findByIdentifier(payload.kind, payload.pending)) return res.status(409).json({ error: 'Аккаунт уже существует' });
  const username = uniqueUsername(req.body?.username || displayName);
  const color = AVATAR_COLORS[crypto.randomInt(0, AVATAR_COLORS.length)];
  const ts = now();
  const info = db.prepare(`
    INSERT INTO users (username, phone, email, display_name, password_hash, avatar_color, bio, last_seen, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      username,
      payload.kind === 'phone' ? payload.pending : null,
      payload.kind === 'email' ? payload.pending : null,
      displayName, hashPassword(password), color, '', ts, ts,
    );
  const user = getUser(Number(info.lastInsertRowid));
  const support = ensureSupport();
  const chatId = createDirectChat(support.id, user.id, ts);
  addMessage({ chatId, senderId: support.id, kind: 'text', text: SUPPORT_TEXT });
  res.json({ ok: true, token: authToken(user.id), user: publicUser(user) });
});

const authFails = new Map();
app.post('/api/auth/login', (req, res) => {
  const ident = normalizeIdentifier(req.body?.identifier);
  if (!ident) return res.status(400).json({ error: 'Некорректный номер или e-mail' });
  const key = `${req.ip || req.socket.remoteAddress}:${ident.value}`;
  const fail = authFails.get(key);
  if (fail && fail.until > now()) return res.status(429).json({ error: 'Слишком много попыток. Попробуйте через 15 минут' });
  const user = findByIdentifier(ident.kind, ident.value);
  if (!user || !checkPassword(String(req.body?.password || ''), user.password_hash)) {
    const n = (fail?.n || 0) + 1;
    authFails.set(key, { n, until: n >= 10 ? now() + 15 * 60e3 : 0 });
    if (authFails.size > 5000) for (const [k, v] of authFails) if (v.until < now() && v.n < 3) authFails.delete(k);
    return res.status(401).json({ error: 'Неверный номер/почта или пароль' });
  }
  authFails.delete(key);
  db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(now(), user.id);
  res.json({ ok: true, token: authToken(user.id), user: publicUser(getUser(user.id)) });
});

/* ---- me ---- */

app.get('/api/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

/* ------------------------- E2EE: публикация ключа -------------------------- */
/* Сервер видит только открытый ключ устройства. Приватный ключ генерируется
   в браузере (WebCrypto, ECDH P-256) и остаётся в localStorage. */
app.post('/api/e2ee/key', requireAuth, (req, res) => {
  const k = req.body?.publicKey;
  const ok = k && k.kty === 'EC' && k.crv === 'P-256' &&
    typeof k.x === 'string' && typeof k.y === 'string' &&
    k.x.length >= 20 && k.x.length <= 128 && k.y.length >= 20 && k.y.length <= 128;
  if (!ok) return res.status(400).json({ error: 'Неверный открытый ключ' });
  const payload = JSON.stringify({ kty: 'EC', crv: 'P-256', x: k.x, y: k.y });
  db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(payload, req.user.id);
  const user = publicUser(getUser(req.user.id));
  for (const chatId of userChatIds(req.user.id)) {
    for (const uid of memberIds(chatId)) if (uid !== req.user.id) sendTo(uid, { type: 'user:updated', user });
  }
  res.json({ ok: true, user });
});

app.patch('/api/me', requireAuth, (req, res) => {
  const b = req.body || {};
  const displayName = String(b.displayName ?? req.user.display_name).trim().slice(0, 40);
  const bio = String(b.bio ?? req.user.bio).slice(0, 200);
  const color = AVATAR_COLORS.includes(b.avatarColor) ? b.avatarColor : req.user.avatar_color;
  let username = req.user.username;
  if (b.username) {
    const candidate = String(b.username).toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (candidate.length < 3) return res.status(400).json({ error: 'Ник — минимум 3 символа (a-z, 0-9, _)' });
    const taken = byUsername(candidate);
    if (taken && taken.id !== req.user.id) return res.status(409).json({ error: 'Этот ник уже занят' });
    username = candidate;
  }
  if (displayName.length < 2) return res.status(400).json({ error: 'Слишком короткое имя' });
  /* Кастомный эмодзи/иконка рядом с именем (Unicode; без HTML/CSS injection). */
  let avatarIcon = req.user.avatar_icon || null;
  if (b.avatarIcon !== undefined) {
    const v = String(b.avatarIcon || '').trim();
    if (!v) avatarIcon = null;
    else if (v.length > 8) return res.status(400).json({ error: 'Иконка должна быть одним эмодзи' });
    else if (/[<>&"'`\\]/.test(v)) return res.status(400).json({ error: 'Недопустимый символ в иконке' });
    else avatarIcon = v;
  }
  const boolFlag = (v, cur) => (v === undefined ? !!cur : !!v);
  const hideOnline = boolFlag(b.hideOnline ?? b.privacy?.hideOnline, req.user.hide_online);
  const hideLastSeen = boolFlag(b.hideLastSeen ?? b.privacy?.hideLastSeen, req.user.hide_last_seen);
  const hideTyping = boolFlag(b.hideTyping ?? b.privacy?.hideTyping, req.user.hide_typing);
  const hideRead = boolFlag(b.hideRead ?? b.privacy?.hideRead, req.user.hide_read);
  db.prepare(`UPDATE users SET display_name = ?, bio = ?, avatar_color = ?, username = ?, avatar_icon = ?,
      hide_online = ?, hide_last_seen = ?, hide_typing = ?, hide_read = ? WHERE id = ?`)
    .run(displayName, bio, color, username, avatarIcon,
      hideOnline ? 1 : 0, hideLastSeen ? 1 : 0, hideTyping ? 1 : 0, hideRead ? 1 : 0, req.user.id);
  const updated = getUser(req.user.id);
  for (const chatId of userChatIds(req.user.id)) {
    broadcastToChat(chatId, { type: 'user:updated', user: publicUser(updated) });
  }
  res.json({ user: publicUser(updated) });
});

app.delete('/api/me', requireAuth, (req, res) => {
  const id = req.user.id;
  const phone = req.user.phone;
  const email = req.user.email;
  tx(() => {
    const createdChats = db.prepare('SELECT id FROM chats WHERE created_by = ?').all(id).map((c) => c.id);
    db.prepare('DELETE FROM reactions WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE sender_id = ?)').run(id);
    db.prepare('DELETE FROM messages WHERE sender_id = ?').run(id);
    db.prepare('DELETE FROM calls WHERE caller_id = ? OR callee_id = ?').run(id, id);
    db.prepare('DELETE FROM chat_members WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM secret_keys WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM secret_chats WHERE requested_by = ?').run(id);
    for (const chatId of createdChats) {
      db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE chat_id = ?)').run(chatId);
      db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chatId);
      db.prepare('DELETE FROM chat_members WHERE chat_id = ?').run(chatId);
      db.prepare('DELETE FROM secret_chats WHERE chat_id = ?').run(chatId);
      db.prepare('DELETE FROM chats WHERE id = ?').run(chatId);
    }
    if (phone) db.prepare('DELETE FROM codes WHERE identifier = ?').run(phone);
    if (email) db.prepare('DELETE FROM codes WHERE identifier = ?').run(email);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
  });
  res.json({ ok: true });
});

/* ---- users ---- */

app.get('/api/users', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  const phone = normalizePhone(q);
  const rows = q
    ? db.prepare(`
        SELECT * FROM users WHERE id != ? AND (
          lower(display_name) LIKE lower(?) OR lower(username) LIKE lower(?)
          OR phone = ? OR lower(email) = lower(?)
        ) ORDER BY display_name LIMIT 30`)
      .all(req.user.id, `%${q}%`, `%${q.replace(/^@/, '')}%`, phone || '—', q)
    : db.prepare('SELECT * FROM users WHERE id != ? ORDER BY last_seen DESC LIMIT 30').all(req.user.id);
  res.json({ users: rows.map(publicUser), online: onlineUsers() });
});

/* ---- chats ---- */

app.post('/api/chats/channel', requireAuth, (req, res) => {
  const title = String(req.body?.title || '').trim().slice(0, 60);
  if (title.length < 2) return res.status(400).json({ error: 'Название канала слишком короткое' });
  const description = String(req.body?.description || '').slice(0, 300);
  const ts = now();
  const color = AVATAR_COLORS[crypto.randomInt(0, AVATAR_COLORS.length)];
  const chatId = tx(() => {
    const info = db.prepare('INSERT INTO chats (type, title, avatar_color, created_by, created_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('channel', title, color, req.user.id, ts, ts);
    const id = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(id, req.user.id, 'owner', ts);
    void description;
    return id;
  });
  for (const uid of memberIds(chatId)) sendTo(uid, { type: 'chat:new', chat: chatSummary(chatId, uid) });
  res.json({ chat: chatSummary(chatId, req.user.id) });
});

app.get('/api/chats', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT c.id FROM chats c JOIN chat_members m ON m.chat_id = c.id
    WHERE m.user_id = ? ORDER BY c.last_message_at DESC, c.id DESC`).all(req.user.id);
  res.json({ chats: rows.map((r) => chatSummary(r.id, req.user.id)), online: onlineUsers() });
});

app.post('/api/chats', requireAuth, (req, res) => {
  const otherId = Number(req.body?.userId);
  const other = getUser(otherId);
  if (!other || other.id === req.user.id) return res.status(400).json({ error: 'Пользователь не найден' });
  const existing = db.prepare(`
    SELECT c.id FROM chats c
    JOIN chat_members a ON a.chat_id = c.id AND a.user_id = ?
    JOIN chat_members b ON b.chat_id = c.id AND b.user_id = ?
    WHERE c.type = 'direct'`).get(req.user.id, other.id);
  if (existing) return res.json({ chat: chatSummary(existing.id, req.user.id) });
  const ts = now();
  const chatId = tx(() => {
    const info = db.prepare('INSERT INTO chats (type, created_by, created_at, last_message_at) VALUES (?, ?, ?, ?)')
      .run('direct', req.user.id, ts, ts);
    const id = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)').run(id, req.user.id, ts);
    db.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)').run(id, other.id, ts);
    return id;
  });
  sendTo(other.id, { type: 'chat:new', chat: chatSummary(chatId, other.id) });
  res.json({ chat: chatSummary(chatId, req.user.id) });
});

/* ----------------------- Secret chat: key + approval ----------------------- */

app.post('/api/secret/key', requireAuth, (req, res) => {
  const k = req.body?.publicKey;
  const ok = k && k.kty === 'EC' && k.crv === 'P-256' &&
    typeof k.x === 'string' && typeof k.y === 'string' &&
    k.x.length >= 20 && k.x.length <= 128 && k.y.length >= 20 && k.y.length <= 128;
  if (!ok) return res.status(400).json({ error: 'Неверный открытый ключ' });
  const keyId = String(req.body?.keyId || '').trim().slice(0, 32);
  if (!keyId || !/^[A-Za-z0-9_-]{4,32}$/.test(keyId)) return res.status(400).json({ error: 'Неверный keyId' });
  const payload = JSON.stringify({ kty: 'EC', crv: 'P-256', x: k.x, y: k.y });
  db.prepare(`
    INSERT INTO secret_keys (user_id, key_id, public_key, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET key_id = excluded.key_id, public_key = excluded.public_key`)
    .run(req.user.id, keyId, payload, now());
  const user = publicUser(getUser(req.user.id));
  for (const chatId of userChatIds(req.user.id)) {
    for (const uid of memberIds(chatId)) if (uid !== req.user.id) sendTo(uid, { type: 'user:updated', user });
  }
  res.json({ ok: true, user });
});

function findSecretChat(aId, bId) {
  return db.prepare(`
    SELECT c.id FROM chats c
    JOIN chat_members a ON a.chat_id = c.id AND a.user_id = ?
    JOIN chat_members b ON b.chat_id = c.id AND b.user_id = ?
    WHERE c.type = 'secret'`).get(aId, bId);
}
const secretChatInfo = (chatId) => db.prepare('SELECT * FROM secret_chats WHERE chat_id = ?').get(chatId);

app.post('/api/chats/secret', requireAuth, (req, res) => {
  const otherId = Number(req.body?.userId);
  const other = getUser(otherId);
  if (!other || other.id === req.user.id) return res.status(400).json({ error: 'Пользователь не найден' });
  const myKey = db.prepare('SELECT key_id FROM secret_keys WHERE user_id = ?').get(req.user.id);
  if (!myKey) return res.status(400).json({ error: 'Сначала откройте защищённый keyring (мастер-пароль)' });
  const existing = findSecretChat(req.user.id, other.id);
  if (existing) return res.json({ chat: chatSummary(existing.id, req.user.id) });
  const ts = now();
  const chatId = tx(() => {
    const info = db.prepare('INSERT INTO chats (type, created_by, created_at, last_message_at) VALUES (?, ?, ?, ?)')
      .run('secret', req.user.id, ts, ts);
    const id = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)').run(id, req.user.id, ts);
    db.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)').run(id, other.id, ts);
    db.prepare('INSERT INTO secret_chats (chat_id, requested_by, state, key_id_a, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, req.user.id, 'requested', myKey.key_id, ts);
    return id;
  });
  sendTo(other.id, { type: 'secret:request', chat: chatSummary(chatId, other.id) });
  res.json({ chat: chatSummary(chatId, req.user.id) });
});

app.post('/api/chats/:id/secret/approve', requireAuth, (req, res) => {
  const chatId = Number(req.params.id);
  if (!isMember(chatId, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const sc = secretChatInfo(chatId);
  if (!sc || sc.state !== 'requested') return res.status(400).json({ error: 'Нет запроса на секретный чат' });
  if (sc.requested_by === req.user.id) return res.status(400).json({ error: 'Одобрить должен второй участник' });
  const myKey = db.prepare('SELECT key_id FROM secret_keys WHERE user_id = ?').get(req.user.id);
  if (!myKey) return res.status(400).json({ error: 'Сначала откройте защищённый keyring (мастер-пароль)' });
  db.prepare('UPDATE secret_chats SET state = ?, key_id_b = ?, approved_at = ? WHERE chat_id = ?')
    .run('approved', myKey.key_id, now(), chatId);
  for (const uid of memberIds(chatId)) sendTo(uid, { type: 'secret:approved', chat: chatSummary(chatId, uid) });
  res.json({ chat: chatSummary(chatId, req.user.id) });
});

app.post('/api/chats/:id/secret/reject', requireAuth, (req, res) => {
  const chatId = Number(req.params.id);
  if (!isMember(chatId, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const sc = secretChatInfo(chatId);
  if (!sc || sc.state !== 'requested') return res.status(400).json({ error: 'Нет запроса' });
  db.prepare('UPDATE secret_chats SET state = ?, rejected_at = ? WHERE chat_id = ?').run('rejected', now(), chatId);
  for (const uid of memberIds(chatId)) sendTo(uid, { type: 'secret:rejected', chatId });
  res.json({ ok: true });
});

app.post('/api/chats/group', requireAuth, (req, res) => {
  const title = String(req.body?.title || '').trim().slice(0, 60);
  const ids = [...new Set((req.body?.memberIds || []).map(Number).filter((n) => Number.isInteger(n) && n !== req.user.id))];
  if (title.length < 2) return res.status(400).json({ error: 'Название группы слишком короткое' });
  const ts = now();
  const color = AVATAR_COLORS[crypto.randomInt(0, AVATAR_COLORS.length)];
  const chatId = tx(() => {
    const info = db.prepare('INSERT INTO chats (type, title, avatar_color, created_by, created_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('group', title, color, req.user.id, ts, ts);
    const id = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(id, req.user.id, 'owner', ts);
    for (const uid of ids) if (getUser(uid)) {
      db.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)').run(id, uid, ts);
    }
    return id;
  });
  for (const uid of memberIds(chatId)) sendTo(uid, { type: 'chat:new', chat: chatSummary(chatId, uid) });
  res.json({ chat: chatSummary(chatId, req.user.id) });
});

app.get('/api/chats/:id/messages', requireAuth, (req, res) => {
  const chatId = Number(req.params.id);
  if (!isMember(chatId, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const limit = Math.min(Math.max(Number(req.query.limit) || 40, 1), 100);
  const rows = db.prepare('SELECT * FROM messages WHERE chat_id = ? AND id < ? ORDER BY id DESC LIMIT ?')
    .all(chatId, before, limit).reverse();
  res.json({
    messages: rows.map((r) => ({ ...publicMessage(r, req.user.id), reply: replyPreview(r.reply_to, req.user.id) })),
    hasMore: rows.length === limit,
  });
});

app.post('/api/chats/:id/messages', requireAuth, (req, res) => {
  const chatId = Number(req.params.id);
  if (!isMember(chatId, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const text = String(req.body?.text || '').trim();
  const kind = ['text', 'image', 'file', 'voice'].includes(req.body?.kind) ? req.body.kind : 'text';
  const attachment = req.body?.attachment || null;
  const reqEnc = String(req.body?.enc || '');
  const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);

  /* Channels: только owner/admin публикуют; участники читают + реакции. */
  if (chat?.type === 'channel') {
    const m = db.prepare('SELECT role FROM chat_members WHERE chat_id = ? AND user_id = ?').get(chatId, req.user.id);
    if (!m || !['owner', 'admin'].includes(m.role)) return res.status(403).json({ error: 'В каналах публикуют администраторы' });
  }

  /* ---------- Секретный чат: только зашифрованный текст, никакого plaintext ---------- */
  if (chat?.type === 'secret') {
    const sc = secretChatInfo(chatId);
    if (sc?.state !== 'approved') return res.status(403).json({ error: 'Секретный чат ещё не одобрен вторым участником' });
    if (kind !== 'text') return res.status(400).json({ error: 'В секретном чате пока можно отправлять только текст' });
    if (attachment) return res.status(400).json({ error: 'Вложения в секретном чате не разрешены' });
    if (reqEnc !== 'e2ee.secret.v1') return res.status(400).json({ error: 'Секретный чат не принимает plaintext' });
    if (!/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(text)) return res.status(400).json({ error: 'Неверный формат зашифрованного сообщения' });
    const replyTo = null; // replies in secret chat disabled for safe previews
    const row = addMessage({ chatId, senderId: req.user.id, kind, text, attachment: null, replyTo, enc: 'e2ee.secret.v1' });
    res.json({ message: { ...publicMessage(row, req.user.id), reply: null } });
    return;
  }

  const enc = reqEnc === 'e2ee.v1' ? 'e2ee.v1' : null;
  if (!text && !attachment) return res.status(400).json({ error: 'Пустое сообщение' });
  if (enc && (kind !== 'text' || !text)) return res.status(400).json({ error: 'Неверный формат шифрования' });
  const replyTo = Number(req.body?.replyTo) || null;
  const row = addMessage({ chatId, senderId: req.user.id, kind, text, attachment, replyTo, enc });
  res.json({ message: { ...publicMessage(row, req.user.id), reply: replyPreview(replyTo, req.user.id) } });
});

app.patch('/api/messages/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Сообщение не найдено' });
  if (row.sender_id !== req.user.id) return res.status(403).json({ error: 'Можно редактировать только свои сообщения' });
  const ts = now();
  const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(row.chat_id);

  if (chat?.type === 'secret') {
    const text = String(req.body?.text || '').trim();
    if (req.body?.enc !== 'e2ee.secret.v1') return res.status(400).json({ error: 'Секретный чат не принимает plaintext' });
    if (!/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(text)) return res.status(400).json({ error: 'Неверный формат зашифрованного сообщения' });
    db.prepare('UPDATE messages SET text = ?, enc = ?, edited_at = ? WHERE id = ?').run(text.slice(0, 12000), 'e2ee.secret.v1', ts, row.id);
  } else {
    const enc = req.body?.enc === 'e2ee.v1' ? 'e2ee.v1' : (req.body?.enc === null ? null : (row.enc || null));
    db.prepare('UPDATE messages SET text = ?, enc = ?, edited_at = ? WHERE id = ?')
      .run(String(req.body?.text || '').slice(0, 12000), enc, ts, row.id);
  }
  const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(row.id);
  for (const uid of memberIds(row.chat_id)) sendTo(uid, { type: 'message:edit', message: publicMessage(updated, uid) });
  res.json({ message: publicMessage(updated, req.user.id) });
});

app.delete('/api/messages/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Сообщение не найдено' });
  if (row.sender_id !== req.user.id) return res.status(403).json({ error: 'Можно удалять только свои сообщения' });
  db.prepare('UPDATE messages SET deleted_at = ? WHERE id = ?').run(now(), row.id);
  for (const uid of memberIds(row.chat_id)) sendTo(uid, { type: 'message:delete', messageId: row.id, chatId: row.chat_id });
  res.json({ ok: true });
});

app.post('/api/chats/:id/read', requireAuth, (req, res) => {
  const chatId = Number(req.params.id);
  if (!isMember(chatId, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const messageId = Number(req.body?.messageId) || 0;
  db.prepare('UPDATE chat_members SET last_read_id = MAX(last_read_id, ?) WHERE chat_id = ? AND user_id = ?')
    .run(messageId, chatId, req.user.id);
  if (!req.user.hide_read) for (const uid of memberIds(chatId)) sendTo(uid, { type: 'read', chatId, userId: req.user.id, messageId });
  res.json({ ok: true });
});

app.post('/api/messages/:id/reactions', requireAuth, (req, res) => {
  const messageId = Number(req.params.id);
  const message = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
  if (!message || !isMember(message.chat_id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const emoji = String(req.body?.emoji || '').slice(0, 8);
  if (!emoji) return res.status(400).json({ error: 'Нет эмодзи' });
  const existing = db.prepare('SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
    .get(messageId, req.user.id, emoji);
  if (existing) db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(messageId, req.user.id, emoji);
  else db.prepare('INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)').run(messageId, req.user.id, emoji, now());
  for (const uid of memberIds(message.chat_id)) {
    sendTo(uid, { type: 'reaction', messageId, chatId: message.chat_id, reactions: reactionsFor(messageId, uid) });
  }
  res.json({ ok: true, reactions: reactionsFor(messageId, req.user.id) });
});

app.get('/api/calls', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT c.*, u.display_name AS peer_name, u.avatar_color AS peer_color FROM calls c
    JOIN users u ON u.id = CASE WHEN c.caller_id = ? THEN c.callee_id ELSE c.caller_id END
    WHERE c.caller_id = ? OR c.callee_id = ?
    ORDER BY c.started_at DESC LIMIT 40`).all(req.user.id, req.user.id, req.user.id);
  res.json({ calls: rows.map((r) => ({ id: r.id, status: r.status, duration: r.duration, startedAt: r.started_at, peerName: r.peer_name, peerColor: r.peer_color })) });
});

/* ---- uploads ---- */

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 8);
    cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`);
  },
});
const SAFE_MIME = /^(image\/(jpeg|png|webp|gif|avif|heic|heif)|audio\/(mpeg|mp4|ogg|webm|wav|x-m4a|aac)|video\/(mp4|webm|quicktime)|application\/(pdf|zip|x-zip-compressed|msword|vnd\.openxmlformats-officedocument\.[a-z.-]+|vnd\.ms-[a-z]+|octet-stream))$/i;
const upload = multer({
  storage,
  limits: { fileSize: 30 * 1024 * 1024, files: 1, fields: 4 },
  fileFilter: (req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    // SVG/HTML/JS не принимаем: они исполняются в браузере и дают XSS
    if (!SAFE_MIME.test(mime)) return cb(new Error('Этот тип файла не поддерживается'));
    cb(null, true);
  },
});

app.post('/api/upload', requireAuth, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Файл не получен' });
  const url = `/uploads/${req.file.filename}`;
  res.json({
    url,
    name: String(req.file.originalname || 'файл').replace(/[\u0000-\u001f]/g, '').slice(0, 200),
    size: req.file.size,
    mime: req.file.mimetype,
    isImage: /^image\//.test(req.file.mimetype),
    isAudio: /^audio\//.test(req.file.mimetype),
  });
});

/* ---- static ---- */

app.use('/uploads', (req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; sandbox");
  next();
}, express.static(UPLOAD_DIR, { maxAge: '30d', immutable: true }));
app.use('/landing', express.static(path.join(process.cwd(), 'landing'), { maxAge: DEV ? 0 : '1h', etag: !DEV }));

/* Routing: `/` = landing, `/app` = web messenger. */
app.get('/app', (req, res) => res.sendFile(path.join(process.cwd(), 'public', 'index.html')));
app.use(express.static(path.join(process.cwd(), 'landing'), { maxAge: DEV ? 0 : '1h', index: 'index.html', etag: !DEV }));
app.use(express.static(path.join(process.cwd(), 'public'), { maxAge: DEV ? 0 : '1h', index: false, etag: !DEV }));
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
  if (req.path === '/app' || req.path.startsWith('/app/')) return res.sendFile(path.join(process.cwd(), 'public', 'index.html'));
  return next();
});
app.use((err, req, res, next) => {
  console.error('[volna] error', err?.message || err);
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Файл больше 30 МБ' : 'Не удалось загрузить файл';
    return res.status(400).json({ error: msg });
  }
  if (err?.message === 'Этот тип файла не поддерживается') return res.status(400).json({ error: err.message });
  res.status(500).json({ error: DEV ? String(err?.message || err) : 'Внутренняя ошибка' });
});

/* ---- http + ws ---- */

const server = http.createServer(app);
function rejectUpgrade(socket, status = 401, message = 'Unauthorized') {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
  } catch {}
  try { socket.destroy(); } catch {}
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') return rejectUpgrade(socket, 404, 'Not Found');
  if (!originAllowed(req)) return rejectUpgrade(socket, 403, 'Forbidden');
  const payload = verify(url.searchParams.get('token') || '');
  const user = payload?.uid ? getUser(payload.uid) : null;
  if (!user) return rejectUpgrade(socket, 401, 'Unauthorized');
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.userId = user.id;
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  const uid = ws.userId;
  if (!sockets.has(uid)) sockets.set(uid, new Set());
  sockets.get(uid).add(ws);
  db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(now(), uid);
  broadcastPresence(uid, true);

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  let wsWindow = now();
  let wsCount = 0;

  ws.send(JSON.stringify({ type: 'hello', online: onlineUsers() }));

  ws.on('message', (raw) => {
    if (now() - wsWindow > 10e3) { wsWindow = now(); wsCount = 0; }
    if (++wsCount > 120) return ws.close(1008, 'rate limit');
    let data;
    try { data = JSON.parse(String(raw)); } catch { return; }
    if (!data || typeof data.type !== 'string') return;

    if (data.type === 'ping') return ws.send(JSON.stringify({ type: 'pong' }));

    if (data.type === 'typing') {
      const chatId = Number(data.chatId);
      if (!isMember(chatId, uid)) return;
      if (getUser(uid)?.hide_typing) return;
      broadcastToChat(chatId, { type: 'typing', chatId, userId: uid, on: !!data.on }, uid);
      return;
    }

    if (data.type === 'read') {
      const chatId = Number(data.chatId);
      const messageId = Number(data.messageId) || 0;
      if (!isMember(chatId, uid)) return;
      db.prepare('UPDATE chat_members SET last_read_id = MAX(last_read_id, ?) WHERE chat_id = ? AND user_id = ?')
        .run(messageId, chatId, uid);
      if (!getUser(uid)?.hide_read) broadcastToChat(chatId, { type: 'read', chatId, userId: uid, messageId });
      return;
    }

    if (data.type === 'call:start') {
      const chatId = Number(data.chatId);
      const to = Number(data.to);
      if (!isMember(chatId, uid) || !getUser(to)) return;
      if (!sockets.has(to) || sockets.get(to).size === 0) {
        return ws.send(JSON.stringify({ type: 'call:unavailable', chatId }));
      }
      const busy = [...activeCalls.values()].some((c) => [c.caller_id, c.callee_id].includes(to) && ['ringing', 'active'].includes(c.status));
      if (busy) return ws.send(JSON.stringify({ type: 'call:busy', chatId }));
      const id = crypto.randomUUID();
      const call = { id, chat_id: chatId, caller_id: uid, callee_id: to, status: 'ringing', started_at: now(), ended_at: null, duration: null };
      db.prepare('INSERT INTO calls (id, chat_id, caller_id, callee_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, chatId, uid, to, 'ringing', call.started_at);
      activeCalls.set(id, call);
      sendTo(to, { type: 'call:incoming', call: callPublic(call), from: publicUser(getUser(uid)), chatId });
      ws.send(JSON.stringify({ type: 'call:ringing', call: callPublic(call) }));
      setTimeout(() => {
        const c = activeCalls.get(id);
        if (c?.status === 'ringing') finishCall(id, 'missed', 'missed');
      }, CALL_TIMEOUT);
      return;
    }

    if (data.type === 'call:accept') {
      const c = activeCalls.get(String(data.callId));
      if (!c || c.callee_id !== uid || c.status !== 'ringing') return;
      c.status = 'active';
      c.started_at = now();
      db.prepare('UPDATE calls SET status = ?, started_at = ? WHERE id = ?').run('active', c.started_at, c.id);
      sendTo(c.caller_id, { type: 'call:accepted', call: callPublic(c) });
      return;
    }

    if (data.type === 'call:decline') {
      const c = activeCalls.get(String(data.callId));
      if (!c || (c.callee_id !== uid && c.caller_id !== uid)) return;
      finishCall(c.id, 'declined', 'declined');
      return;
    }

    if (data.type === 'call:signal') {
      const c = activeCalls.get(String(data.callId));
      if (!c || ![c.caller_id, c.callee_id].includes(uid)) return;
      const peer = c.caller_id === uid ? c.callee_id : c.caller_id;
      sendTo(peer, { type: 'call:signal', callId: c.id, data: data.data });
      return;
    }

    if (data.type === 'call:end') {
      const c = activeCalls.get(String(data.callId));
      if (!c || ![c.caller_id, c.callee_id].includes(uid)) return;
      finishCall(c.id, 'ended', 'ended');
    }
  });

  ws.on('close', () => {
    const set = sockets.get(uid);
    if (set) {
      set.delete(ws);
      if (set.size === 0) {
        sockets.delete(uid);
        db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(now(), uid);
        broadcastPresence(uid, false);
        for (const c of activeCalls.values()) {
          if ((c.caller_id === uid || c.callee_id === uid) && ['ringing', 'active'].includes(c.status)) {
            finishCall(c.id, c.status === 'active' ? 'ended' : 'missed', 'disconnected');
          }
        }
      }
    }
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 25e3);
wss.on('close', () => clearInterval(heartbeat));

const HOST = process.env.HOST || '0.0.0.0';

server.listen(PORT, HOST, () => {
  console.log(`\n  VOLNA  ·  сервер запущен`);
  console.log(`  http://${HOST.includes(':') ? `[${HOST}]` : HOST}:${PORT}`);
  console.log(`  режим: ${DEV ? 'dev (коды в ответе/консоли, мастер-код 000000)' : 'production'}\n`);
});
