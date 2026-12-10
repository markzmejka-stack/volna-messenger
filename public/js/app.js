import { CONFIG, setServer, clearServer, apiUrl } from './config.js';
import { api, getToken, setToken, ApiError, serverReachable } from './api.js';
import {
  state, on, emit, setMe, loadCachedMe, upsertChat, upsertMessage, activeChat, totalUnread,
} from './store.js';
import {
  $, $$, esc, icon, avatar, initials, fmtTime, fmtDay, fmtLast, fmtDuration, fmtSize, fmtSeen,
  linkify, toast, haptic, openSheet, closeSheet, confirmSheet, promptSheet, debounce, scrollToBottom, isNearBottom,
} from './ui.js';
import { CallManager } from './calls.js';
import * as SecretE2EE from './crypto/secret-e2ee.js';
import { wsUrl } from './config.js';

/* ================================ globals ================================= */

let socket = null;
let reconnectDelay = 800;
let reconnectTimer = null;
let heartbeat = null;
let typingTimer = null;
let typingSentAt = 0;
let chatQuery = '';
let peopleQuery = '';
let auth = { mode: 'phone', identifier: '', devCode: '', kind: 'phone', isNew: false, signupToken: '', resendUntil: 0, timer: null };
let voiceAudio = null;
let voiceBtn = null;
let recorder = null;
let recChunks = [];
let recStarted = 0;
let recTimer = null;
let pendingScroll = true;

const callManager = new CallManager({
  send: wsSend,
  onChatRefresh: () => { loadChats(); renderTab(); },
});

/* ================================ themes ================================= */

const THEMES = [
  { id: 'wave-dark', name: 'Волна (тёмная)', note: 'графит + бирюза · по умолчанию', colors: ['#0B1416', '#101E21', '#00A896'] },
  { id: 'wave-light', name: 'Волна (светлая)', note: 'чистый белый + бирюза', colors: ['#FFFFFF', '#F4F6F8', '#00A896'] },
  { id: 'aurora', name: 'Волна', note: 'стекло и глубина', colors: ['#8b7bff', '#c06bff', '#38e2c8'] },
  { id: 'graphite', name: 'Графит', note: 'швейцарский монохром', colors: ['#0e0e0f', '#f2f1ec', '#ff4a1f'] },
  { id: 'paper', name: 'Бумага', note: 'редакционный сериф', colors: ['#f1eadf', '#171410', '#b4441f'] },
  { id: 'terminal', name: 'Терминал', note: 'фосфор и моно', colors: ['#050806', '#45ff7e', '#cdf7c0'] },
  { id: 'sea', name: 'Море', note: 'глубина и соль', colors: ['#061a25', '#63d6c4', '#e0c084'] },
  { id: 'poster', name: 'Афиша', note: 'плакат, рамки, тени', colors: ['#f1e3cb', '#e2431f', '#1f3fbf'] },
  { id: 'brass', name: 'Латунь', note: 'уголь и золото', colors: ['#0d0d0c', '#c8a86b', '#efe7d6'] },
  { id: 'minimal', name: 'Минимал', note: 'свет, воздух, линии', colors: ['#f8f8f8', '#171717', '#dcdcd7'] },
];

function applyTheme(id) {
  const theme = THEMES.some((t) => t.id === id) ? id : 'wave-dark';
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('volna.theme', theme);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content',
    theme === 'wave-dark' ? '#071012' :
      theme === 'wave-light' ? '#FFFFFF' :
        theme === 'minimal' ? '#f8f8f8' : theme === 'paper' || theme === 'poster' ? '#f1eadf' : theme === 'sea' ? '#061a25' : theme === 'terminal' ? '#050806' : '#0e0e0f');
}

function openThemeSheet() {
  const current = localStorage.getItem('volna.theme') || 'minimal';
  openSheet(`
    <div class="sheet-title">Стиль · выберите направление</div>
    <div class="theme-grid">
      ${THEMES.map((t, i) => `
        <button class="theme-card ${t.id === current ? 'active' : ''}" data-theme-pick="${t.id}">
          <span class="theme-preview" style="--p1:${t.colors[0]};--p2:${t.colors[1]};--p3:${t.colors[2]}">
            <i></i><i></i><i></i>
          </span>
          <span class="theme-name"><b>${i}.</b> ${esc(t.name)}</span>
          <span class="theme-note">${esc(t.note)}</span>
          <span class="theme-check">${t.id === current ? '✓' : ''}</span>
        </button>`).join('')}
    </div>
    <p style="padding:6px 14px 10px;color:var(--muted);font-size:11.5px;line-height:1.5">
      Стиль применяется сразу. 0 — текущая тема, остальные — новые направления.
    </p>
  `, {
    onMount(sheet) {
      sheet.querySelectorAll('[data-theme-pick]').forEach((b) => {
        b.onclick = () => {
          applyTheme(b.dataset.themePick);
          sheet.querySelectorAll('.theme-card').forEach((c) => {
            const on = c === b;
            c.classList.toggle('active', on);
            c.querySelector('.theme-check').textContent = on ? '✓' : '';
          });
          if (state.tab === 'settings') renderSettings();
          haptic();
        };
      });
    },
  });
}

applyTheme(localStorage.getItem('volna.theme') || 'wave-dark');
try { if (localStorage.getItem('volna.animations') === 'off') document.documentElement.dataset.anim = 'off'; } catch (e) {}

/* Первый вход: выбор базового стиля и режима анимаций. */
function maybeShowOnboarding() {
  if (localStorage.getItem('volna.onboarded')) return;
  const current = localStorage.getItem('volna.theme') || 'minimal';
  const animOn = localStorage.getItem('volna.animations') !== 'off';
  openSheet(`
    <div class="sheet-title">Первый вход · настройка</div>
    <p class="hint">Выбери базовый стиль и режим анимаций. Это сохраняется на этом устройстве.</p>
    <div class="ob-block">
      <div class="ob-label">Стиль</div>
      <div class="theme-grid">
        ${THEMES.map((t, i) => `
          <button class="theme-card ${t.id === current ? 'active' : ''}" data-theme-pick="${t.id}">
            <span class="theme-preview" style="--p1:${t.colors[0]};--p2:${t.colors[1]};--p3:${t.colors[2]}">
              <i></i><i></i><i></i>
            </span>
            <span class="theme-name"><b>${i}.</b> ${esc(t.name)}</span>
            <span class="theme-note">${esc(t.note)}</span>
            <span class="theme-check">${t.id === current ? '✓' : ''}</span>
          </button>`).join('')}
      </div>
    </div>
    <div class="ob-block">
      <div class="ob-label">Анимации</div>
      <div class="seg">
        <button id="animOn" class="${animOn ? 'active' : ''}">Включить</button>
        <button id="animOff" class="${!animOn ? 'active' : ''}">Выключить</button>
      </div>
    </div>
    <button class="sheet-item" id="onboardDone">Готово</button>
  `, {
    onMount(sheet) {
      sheet.querySelectorAll('[data-theme-pick]').forEach((b) => {
        b.onclick = () => applyTheme(b.dataset.themePick);
      });
      const on = sheet.querySelector('#animOn');
      const off = sheet.querySelector('#animOff');
      const setAnim = (v) => {
        document.documentElement.dataset.anim = v;
        localStorage.setItem('volna.animations', v);
        on.classList.toggle('active', v === 'on');
        off.classList.toggle('active', v !== 'on');
      };
      on.onclick = () => setAnim('on');
      off.onclick = () => setAnim('off');
      sheet.querySelector('#onboardDone').onclick = () => {
        localStorage.setItem('volna.onboarded', '1');
        closeSheet();
      };
    }
  });
}

/* ================================= E2EE ================================== */
/* Сквозное шифрование личных чатов: ECDH P-256 + AES-GCM 256.
   Приватный ключ создаётся в браузере и никогда не отправляется на сервер —
   на сервер уходит только открытый ключ. Сервер хранит и пересылает лишь
   шифротекст, поэтому не может прочитать переписку.
   Группы и медиа (как в Telegram cloud chats) защищены транспортом. */

const E2EE = (() => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const can = typeof crypto !== 'undefined' && crypto.subtle;
  const cache = new Map(); // peerId -> { fp, key }
  let identityPromise = null;

  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  const unb64 = (s) => { const t = String(s).replace(/-/g, '+').replace(/_/g, '/'); const pad = t.length % 4 ? '='.repeat(4 - (t.length % 4)) : ''; return Uint8Array.from(atob(t + pad), (c) => c.charCodeAt(0)); };
  const storeKey = () => `volna.e2ee.id.${state.me?.id || 'anon'}`;
  const fpOf = (k) => `${(k?.x || '').slice(-16)}.${(k?.y || '').slice(-16)}`;

  function savedIdentity() {
    try { return JSON.parse(localStorage.getItem(storeKey()) || 'null'); } catch { return null; }
  }

  async function identity() {
    if (!can) return null;
    if (identityPromise) return identityPromise;
    identityPromise = (async () => {
      const saved = savedIdentity();
      if (saved?.privateKey?.x) {
        const privateKey = await crypto.subtle.importKey('jwk', saved.privateKey, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey']);
        return { privateKey, publicKey: saved.publicKey };
      }
      const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
      const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
      const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
      const publicKey = { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y };
      localStorage.setItem(storeKey(), JSON.stringify({ privateKey: priv, publicKey }));
      return { privateKey: pair.privateKey, publicKey };
    })().catch((e) => { console.warn('e2ee identity', e); return null; });
    return identityPromise;
  }

  async function publish() {
    const id = await identity();
    if (!id || !getToken()) return false;
    const res = await api.post('/api/e2ee/key', { publicKey: id.publicKey }).catch(() => null);
    if (res?.user) {
      setMe({ ...state.me, ...res.user });
      state.chats.forEach((c) => { if (c.other?.id === res.user.id) c.other = { ...c.other, ...res.user }; });
    }
    return !!res;
  }

  async function chatKey(chat) {
    if (!can || !chat || chat.type !== 'direct' || !chat.other?.publicKey) return null;
    const peer = chat.other;
    const fp = fpOf(peer.publicKey);
    const hit = cache.get(peer.id);
    if (hit && hit.fp === fp) return hit.key;
    const me = await identity();
    if (!me) return null;
    const peerKey = await crypto.subtle.importKey('jwk', peer.publicKey, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const key = await crypto.subtle.deriveKey(
      { name: 'ECDH', public: peerKey }, me.privateKey,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
    );
    cache.set(peer.id, { fp, key });
    return key;
  }

  async function encryptMessage(chat, text) {
    const key = await chatKey(chat);
    if (!key || !text) return null;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(text));
    return `v1.${b64(iv)}.${b64(data)}`;
  }

  async function decryptPayload(key, payload) {
    const parts = String(payload || '').split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('bad payload');
    const data = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(parts[1]) }, key, unb64(parts[2]),
    );
    return dec.decode(data);
  }

  async function decryptMessage(chat, m) {
    if (!m || m.enc !== 'e2ee.v1' || m._decrypted) return m;
    m._decrypted = true;
    try {
      const key = await chatKey(chat);
      if (!key) { m.text = '🔒 Ключ собеседника недоступен'; return m; }
      m.text = await decryptPayload(key, m.text);
    } catch {
      m.text = '🔒 Не удалось расшифровать';
    }
    return m;
  }

  async function decryptList(chat, list) {
    const own = list.filter((m) => m.enc === 'e2ee.v1' && !m._decrypted);
    if (!own.length) return false;
    await Promise.all(own.map((m) => decryptMessage(chat, m)));
    return true;
  }

  return { can, identity, publish, chatKey, encryptMessage, decryptMessage, decryptList, fpOf };
})();

/* ================================= boot =================================== */

boot();

async function boot() {
  bindChrome();
  const cached = loadCachedMe();
  if (cached) state.me = cached;

  if (!getToken()) return showAuth();

  try {
    const { user } = await api.get('/api/me');
    setMe(user);
    enterApp();
  } catch (e) {
    if (e.status === 401) showAuth();
    else {
      // сервер недоступен — показываем экран входа с подсказкой
      showAuth();
      setTimeout(() => toast('Сервер недоступен. Проверьте адрес сервера.', 'error'), 300);
    }
  }
}

window.addEventListener('volna:unauthorized', () => showAuth());

function bindChrome() {
  /* WAVE: логотип + аватар в рельсе */
  const tabbar = $('#tabbar');
  if (tabbar && !tabbar.querySelector('.wave-logo')) {
    const logo = document.createElement('div');
    logo.className = 'wave-logo';
    logo.innerHTML = `<img src="/assets/logo-volna-wave.png" alt="Volna" />`;
    tabbar.prepend(logo);
    const account = document.createElement('div');
    account.className = 'wave-account';
    account.id = 'waveAccount';
    tabbar.appendChild(account);
  }
  $('#chatBack').onclick = closeChat;
  $('#chatCall').onclick = () => {
    const chat = activeChat();
    if (chat) callManager.start(chat);
  };
  $('#secretVerify')?.addEventListener('click', () => renderSecretVerify(activeChat()));
  $('#waveFab')?.addEventListener('click', () => {
    state.tab = 'people';
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'people'));
    renderTab();
    setTimeout(() => $('#peopleSearch')?.focus(), 80);
  });

  $('#tabbar').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    haptic();
    state.tab = btn.dataset.tab;
    $$('.tab').forEach((t) => t.classList.toggle('active', t === btn));
    renderTab();
  });

  $('#replyCancel').onclick = () => setReply(null);
  $('#scrollBottom').onclick = () => scrollToBottom($('#messages'));
  $('#msgInput').addEventListener('input', onComposeInput);
  $('#msgInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !isMobile()) { e.preventDefault(); sendCurrent(); }
  });
  $('#sendBtn').onclick = sendCurrent;
  /* Emoji picker (лёгкий): вставка эмодзи в курсор. */
  $('#emojiBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const panel = $('#emojiPanel') || (() => { const d = document.createElement('div'); d.id = 'emojiPanel'; d.className = 'emoji-panel'; d.hidden = true; $('#composer').appendChild(d); return d; })();
    if (!panel.dataset.filled) {
      const emojis = ['😊','😂','❤️','🔥','👍','🎉','🌊','✨','🤔','😢','😮','🙏','👏','💯','🚀','🍕','🎵','📎','🔒','✅'];
      panel.innerHTML = emojis.map((em) => `<button type="button" data-emoji-ins="${em}">${em}</button>`).join('');
      panel.dataset.filled = '1';
      panel.querySelectorAll('[data-emoji-ins]').forEach((b) => {
        b.onclick = () => {
          const input = $('#msgInput');
          const start = input.selectionStart ?? input.value.length;
          const end = input.selectionEnd ?? input.value.length;
          input.value = input.value.slice(0, start) + b.dataset.emojiIns + input.value.slice(end);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
          panel.hidden = true;
        };
      });
    }
    panel.hidden = !panel.hidden;
  });
  document.addEventListener('click', (e) => { const p = $('#emojiPanel'); if (p && !p.hidden && !e.target.closest('#emojiBtn') && !e.target.closest('#emojiPanel')) p.hidden = true; });
  $('#attachBtn').onclick = openAttachSheet;

  const mic = $('#micBtn');
  mic.addEventListener('pointerdown', (e) => { e.preventDefault(); startRecording(); });
  mic.addEventListener('pointerup', () => stopRecording(true));
  mic.addEventListener('pointercancel', () => stopRecording(false));
  mic.addEventListener('contextmenu', (e) => e.preventDefault());

  $('#fileInput').addEventListener('change', (e) => { const f = e.target.files?.[0]; if (f) uploadAndSend(f, 'file'); e.target.value = ''; });
  $('#imageInput').addEventListener('change', (e) => { const f = e.target.files?.[0]; if (f) uploadAndSend(f, 'image'); e.target.value = ''; });

  const chatScreen = $('#chatScreen');
  chatScreen.addEventListener('dragover', (e) => { e.preventDefault(); chatScreen.classList.add('dragging'); });
  chatScreen.addEventListener('dragleave', (e) => { if (e.target === chatScreen) chatScreen.classList.remove('dragging'); });
  chatScreen.addEventListener('drop', (e) => {
    e.preventDefault(); chatScreen.classList.remove('dragging');
    const f = e.dataTransfer?.files?.[0];
    if (f) uploadAndSend(f, f.type.startsWith('image/') ? 'image' : 'file');
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && getToken()) {
      if (!socket || socket.readyState > 1) connectSocket();
      markReadActive();
    }
  });

  window.addEventListener('popstate', () => {
    if ($('#chatScreen').classList.contains('open')) closeChat({ noHistory: true });
  });

  /* Клавиши ПК-версии */
  window.addEventListener('keydown', (e) => {
    if ($('#appScreen').hidden) return;
    const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') || document.activeElement?.isContentEditable;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      state.tab = 'people';
      $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'people'));
      renderTab();
      setTimeout(() => $('#peopleSearch')?.focus(), 80);
      return;
    }
    if (e.key === 'Escape' && !inField) {
      if ($('#chatScreen').classList.contains('open')) closeChat();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === ',') {
      e.preventDefault();
      state.tab = 'settings';
      $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'settings'));
      renderTab();
    }
  });
}

const isMobile = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);

/* ================================ auth UI ================================= */

function showAuth() {
  disconnectSocket();
  $('#appScreen').hidden = true;
  $('#authScreen').hidden = false;
  $('#chatScreen').classList.remove('open');
  if (callManager.isBusy()) callManager.cleanup(), callManager.hideOverlay();
  if (CONFIG.native && !CONFIG.server) return renderAuthServer();
  if (!auth.identifier) renderAuthIdentifier();
  else renderAuthCode();
}

function renderAuthServer(errMsg = '') {
  authShell(`
    <div class="auth-step">
      <h3>Подключение к серверу</h3>
      <p class="hint">Укажите адрес вашего сервера Volna — IP компьютера в Wi-Fi или https-адрес туннеля.</p>
      <form id="srvForm" novalidate>
        <div class="field">
          <label>Адрес сервера</label>
          <input id="srvInput" type="url" inputmode="url" autocomplete="url" placeholder="http://192.168.1.10:8787" value="${esc(CONFIG.server)}" />
        </div>
        <div class="err" id="authErr">${esc(errMsg)}</div>
        <button class="btn" id="srvBtn" type="submit">Подключиться</button>
      </form>
      <div class="auth-alt"><button class="link" id="srvHelp">Как поднять сервер?</button></div>
    </div>
  `);
  setTimeout(() => $('#srvInput').focus(), 150);
  $('#srvHelp').onclick = () => openSheet(`
    <div class="sheet-title">Бесплатный сервер</div>
    <p style="padding:4px 16px 14px;color:var(--muted);font-size:13px;line-height:1.6">
      На компьютере в папке проекта выполните <b style="color:var(--ink)">npm start</b>, затем
      <b style="color:var(--ink)">scripts/tunnel.ps1</b> — он выдаст https-адрес.
      На телефоне в этой же Wi-Fi сети можно указать http://IP-компьютера:8787.
    </p>
  `);
  $('#srvForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const value = $('#srvInput').value.trim();
    if (!/^https?:\/\/.+/i.test(value)) return setAuthErr('Адрес должен начинаться с http:// или https://');
    const btn = $('#srvBtn');
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
    setServer(value);
    const ok = await serverReachable();
    if (!ok) {
      btn.disabled = false; btn.textContent = 'Подключиться';
      return setAuthErr('Сервер не отвечает. Проверьте адрес и что сервер запущен.');
    }
    toast('Сервер доступен');
    renderAuthIdentifier();
  });
}

function authShell(inner) {
  $('#authCard').innerHTML = inner;
  $('#authNote').textContent = 'Продолжая, вы принимаете правила сервиса. Данные хранятся на вашем сервере.';
}

function renderAuthIdentifier(errMsg = '') {
  auth = { ...auth, mode: auth.mode || 'phone' };
  const phone = auth.mode === 'phone';
  authShell(`
    <div class="auth-step">
      <h3>Добро пожаловать</h3>
      <p class="hint">Войдите по российскому номеру или e-mail — пришлём код подтверждения.</p>
      <div class="seg" id="authSeg">
        <button type="button" class="${phone ? 'active' : ''}" data-mode="phone">Телефон</button>
        <button type="button" class="${phone ? '' : 'active'}" data-mode="email">Почта</button>
      </div>
      <form id="identForm" novalidate>
        <div class="field">
          <label>${phone ? 'Номер телефона' : 'E-mail'}</label>
          <input id="identInput" name="identifier" type="${phone ? 'tel' : 'email'}" inputmode="${phone ? 'tel' : 'email'}"
            autocomplete="${phone ? 'tel' : 'email'}" placeholder="${phone ? '+7 999 123-45-67' : 'you@example.com'}"
            value="${esc(auth.identifier || (phone ? '+7 ' : ''))}" />
        </div>
        <div class="err" id="authErr">${esc(errMsg)}</div>
        <button class="btn mt" id="identBtn" type="submit">Получить код</button>
      </form>
      <div class="auth-alt">
        <button class="link" id="toPassword">Войти по паролю</button>
        <button class="link" id="serverLink">Сервер${CONFIG.native ? ' · настройка' : ''}</button>
      </div>
    </div>
  `);

  $('#authSeg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    auth.mode = b.dataset.mode;
    auth.identifier = '';
    renderAuthIdentifier();
    setTimeout(() => $('#identInput')?.focus(), 50);
  });

  const input = $('#identInput');
  if (phone) {
    input.addEventListener('input', () => { input.value = formatPhone(input.value); });
    input.addEventListener('focus', () => { if (!input.value) input.value = '+7 '; });
  }
  setTimeout(() => input.focus(), 120);

  $('#identForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#identBtn');
    const value = input.value.trim();
    const norm = normalizeInput(value, auth.mode);
    if (!norm) return setAuthErr(auth.mode === 'phone' ? 'Введите номер в формате +7 999 123-45-67' : 'Введите корректный e-mail');
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
    try {
      const res = await api.post('/api/auth/request-code', { identifier: norm });
      auth.identifier = norm;
      auth.kind = res.kind || auth.mode;
      auth.devCode = res.devCode || '';
      auth.isNew = !res.exists;
      auth.resendUntil = Date.now() + 60e3;
      renderAuthCode();
    } catch (err) {
      setAuthErr(err.message);
    } finally {
      btn.disabled = false; btn.textContent = 'Получить код';
    }
  });

  $('#toPassword').onclick = renderAuthPassword;
  $('#serverLink').onclick = openServerSheet;
}

function renderAuthCode(errMsg = '') {
  const cells = Array.from({ length: 6 }, (_, i) => `
    <input class="otp-cell" data-otp="${i}" type="text" inputmode="numeric" pattern="[0-9]*"
      maxlength="1" autocomplete="${i === 0 ? 'one-time-code' : 'off'}" aria-label="Цифра ${i + 1}" />`).join('');
  authShell(`
    <div class="auth-step">
      <h3>Введите код</h3>
      <p class="hint">6-значный код отправлен на <b style="color:var(--ink)">${esc(auth.identifier)}</b>. Он действует 10 минут.</p>
      <form id="codeForm" novalidate>
        <div class="otp-row" id="otpRow" aria-label="6-значный код">${cells}</div>
        ${auth.devCode ? `<div class="dev-code">${icon('check')}<span>Демо-режим · код:</span> <b>${esc(auth.devCode)}</b></div>` : ''}
        <div class="err" id="authErr">${esc(errMsg)}</div>
        <button class="btn" id="codeBtn" type="submit">Подтвердить</button>
      </form>
      <div class="auth-alt">
        <button class="link" id="resendBtn" type="button">Отправить код повторно через 00:59</button>
        <button class="link" id="changeBtn" type="button">Изменить</button>
      </div>
    </div>
  `);
  const form = $('#codeForm');
  const inputs = [...document.querySelectorAll('.otp-cell')];
  const readCode = () => inputs.map((i) => i.value).join('');
  const focusCell = (n) => inputs[Math.max(0, Math.min(5, n))]?.focus();

  setTimeout(() => inputs[0]?.focus(), 120);

  inputs.forEach((cell, idx) => {
    cell.addEventListener('input', () => {
      const digit = cell.value.replace(/\D/g, '').slice(-1);
      cell.value = digit;
      cell.classList.toggle('filled', !!digit);
      if (digit) { if (idx < 5) focusCell(idx + 1); }
      if (readCode().length === 6) form.requestSubmit();
    });
    cell.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace') {
        if (cell.value) { cell.value = ''; cell.classList.remove('filled'); return; }
        if (idx > 0) { e.preventDefault(); inputs[idx - 1].value = ''; inputs[idx - 1].classList.remove('filled'); focusCell(idx - 1); }
        return;
      }
      if (e.key === 'ArrowLeft') { e.preventDefault(); focusCell(idx - 1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); focusCell(idx + 1); }
      if (e.key === 'Delete') { cell.value = ''; cell.classList.remove('filled'); }
    });
    cell.addEventListener('paste', (e) => {
      e.preventDefault();
      const digits = (e.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, 6).split('');
      if (!digits.length) return;
      digits.forEach((d, k) => { if (inputs[k]) { inputs[k].value = d; inputs[k].classList.add('filled'); } });
      focusCell(Math.min(5, digits.length));
      if (digits.length === 6) form.requestSubmit();
    });
    cell.addEventListener('focus', () => cell.select());
  });

  form.addEventListener('submit', (e) => { e.preventDefault(); submitCode(readCode()); });
  $('#changeBtn').onclick = () => { auth.identifier = ''; auth.devCode = ''; renderAuthIdentifier(); };
  const resend = $('#resendBtn');
  const fmt = (left) => `Отправить код повторно через ${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
  const tick = () => {
    const left = Math.ceil((auth.resendUntil - Date.now()) / 1000);
    if (left > 0) { resend.textContent = fmt(left); resend.disabled = true; }
    else { resend.textContent = 'Отправить код повторно'; resend.disabled = false; }
  };
  clearInterval(auth.timer);
  auth.timer = setInterval(tick, 250);
  tick();
  resend.onclick = async () => {
    if (Date.now() < auth.resendUntil) return;
    try {
      const res = await api.post('/api/auth/request-code', { identifier: auth.identifier });
      auth.devCode = res.devCode || auth.devCode;
      auth.isNew = !res.exists;
      auth.resendUntil = Date.now() + 60e3;
      toast('Код отправлен повторно');
      renderAuthCode();
    } catch (e) { toast(e.message, 'error'); }
  };
}

async function submitCode(codeArg = '') {
  const inputs = [...document.querySelectorAll('.otp-cell')];
  const code = String(codeArg || (inputs.length ? inputs.map((i) => i.value).join('') : '')).trim();
  if (code.length !== 6 || !/^\d{6}$/.test(code)) {
    setAuthErr('Введите 6 цифр');
    return;
  }
  const btn = $('#codeBtn');
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
  try {
    const res = await api.post('/api/auth/verify', { identifier: auth.identifier, code });
    if (res.isNew) {
      auth.signupToken = res.signupToken;
      auth.kind = res.kind;
      renderAuthRegister();
    } else {
      finishAuth(res.token, res.user);
    }
  } catch (e) {
    /* тряска при неверном коде */
    const row = $('#otpRow');
    if (row) { row.classList.remove('shake'); void row.offsetWidth; row.classList.add('shake'); }
    inputs.forEach((i) => { i.value = ''; i.classList.remove('filled'); });
    setAuthErr(e.message);
    btn.disabled = false; btn.textContent = 'Подтвердить';
    inputs[0]?.focus();
  }
}

function renderAuthRegister(errMsg = '') {
  clearInterval(auth.timer);
  authShell(`
    <div class="auth-step">
      <h3>Создайте профиль</h3>
      <p class="hint">${esc(auth.identifier)} подтверждён. Осталось придумать имя и пароль.</p>
      <form id="regForm" novalidate>
        <div class="field">
          <label>Ваше имя</label>
          <input id="regName" type="text" autocomplete="name" placeholder="Как вас зовут?" maxlength="40" />
        </div>
        <div class="field">
          <label>Пароль</label>
          <input id="regPass" type="password" autocomplete="new-password" placeholder="Минимум 6 символов" />
        </div>
        <div class="err" id="authErr">${esc(errMsg)}</div>
        <button class="btn" id="regBtn" type="submit">Создать аккаунт</button>
      </form>
    </div>
  `);
  setTimeout(() => $('#regName').focus(), 150);
  $('#regForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const displayName = $('#regName').value.trim();
    const password = $('#regPass').value;
    if (displayName.length < 2) return setAuthErr('Имя — минимум 2 символа');
    if (password.length < 6) return setAuthErr('Пароль — минимум 6 символов');
    const btn = $('#regBtn');
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
    try {
      const res = await api.post('/api/auth/complete', { signupToken: auth.signupToken, displayName, password });
      finishAuth(res.token, res.user);
    } catch (err) {
      setAuthErr(err.message);
      btn.disabled = false; btn.textContent = 'Создать аккаунт';
    }
  });
}

function renderAuthPassword(errMsg = '') {
  authShell(`
    <div class="auth-step">
      <h3>Вход по паролю</h3>
      <p class="hint">Введите номер или почту и пароль от аккаунта.</p>
      <form id="passForm" novalidate>
        <div class="field">
          <label>Телефон или e-mail</label>
          <input id="passIdent" type="text" autocomplete="username" placeholder="+7 999 123-45-67" />
        </div>
        <div class="field">
          <label>Пароль</label>
          <input id="passPass" type="password" autocomplete="current-password" placeholder="••••••" />
        </div>
        <div class="err" id="authErr">${esc(errMsg)}</div>
        <button class="btn" id="passBtn" type="submit">Войти</button>
      </form>
      <div class="auth-alt"><button class="link" id="toCode">Войти по коду</button></div>
    </div>
  `);
  setTimeout(() => $('#passIdent').focus(), 120);
  $('#toCode').onclick = renderAuthIdentifier;
  $('#passForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#passBtn');
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
    try {
      const res = await api.post('/api/auth/login', { identifier: $('#passIdent').value.trim(), password: $('#passPass').value });
      finishAuth(res.token, res.user);
    } catch (err) {
      setAuthErr(err.message);
      btn.disabled = false; btn.textContent = 'Войти';
    }
  });
}

function setAuthErr(msg) {
  const el = $('#authErr');
  if (el) el.textContent = msg || '';
}

function formatPhone(raw) {
  let d = String(raw).replace(/\D/g, '');
  if (d.startsWith('8')) d = '7' + d.slice(1);
  if (!d.startsWith('7')) d = '7' + d;
  d = d.slice(0, 11);
  const p = d.slice(1);
  let out = '+7';
  if (p.length) out += ' ' + p.slice(0, 3);
  if (p.length > 3) out += ' ' + p.slice(3, 6);
  if (p.length > 6) out += '-' + p.slice(6, 8);
  if (p.length > 8) out += '-' + p.slice(8, 10);
  return out;
}

function normalizeInput(value, mode) {
  if (mode === 'email') return /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(value) ? value.toLowerCase() : null;
  const d = value.replace(/\D/g, '');
  const full = d.length === 11 && d[0] === '8' ? '7' + d.slice(1) : d.length === 10 ? '7' + d : d;
  return full.length === 11 && full[0] === '7' ? '+' + full : null;
}

function finishAuth(token, user) {
  clearInterval(auth.timer);
  setToken(token);
  setMe(user);
  auth = { mode: 'phone', identifier: '', devCode: '', kind: 'phone', isNew: false, signupToken: '', resendUntil: 0, timer: null };
  enterApp();
  toast(`Добро пожаловать, ${user.displayName.split(' ')[0]}!`);
}

async function renderSecretVerify(chat) {
  if (!chat || chat.type !== 'secret') return;
  if (!SecretE2EE.isUnlocked()) { renderMasterKey(() => renderSecretVerify(activeChat() || chat)); return; }
  const ownPub = SecretE2EE.publicKey();
  const ownKid = SecretE2EE.keyId();
  const peerPub = chat.other?.secretPublicKey;
  const peerKid = chat.other?.secretKeyId || null;
  const peerName = chat.other?.displayName || 'собеседник';
  let sn = '';
  if (ownPub && peerPub) sn = await SecretE2EE.safetyNumber(ownPub, peerPub);
  const verifiedKey = `volna.secret.verified.${peerKid || peerName}`;
  const verified = localStorage.getItem(verifiedKey) === '1';
  const pending = chat.secretState === 'requested';
  const stateLabel = chat.secretState === 'approved' ? 'одобрен' : chat.secretState === 'rejected' ? 'отклонён' : 'ждёт одобрения второго участника';
  openSheet(`
    <div class="sheet-title">🔐 Безопасность секретного чата</div>
    <p class="hint" style="padding:2px 14px 10px">Сверьте Safety Number и Key ID с ${esc(peerName)} по другому каналу. Состояние: ${esc(stateLabel)}.</p>
    <div class="ob-block"><div class="ob-label">Ваш Key ID</div><div class="field"><input readonly value="${esc(ownKid || '')}" /></div></div>
    <div class="ob-block"><div class="ob-label">Key ID собеседника</div><div class="field"><input readonly value="${esc(peerKid || '')}" /></div></div>
    <div class="ob-block"><div class="ob-label">Safety Number</div><div class="field"><textarea readonly rows="3" style="font-variant-numeric:tabular-nums;letter-spacing:.04em">${esc(sn || 'Ключ собеседника недоступен')}</textarea></div></div>
    <div class="seg"><button id="snOk" class="${verified ? 'active' : ''}">Совпадает</button><button id="snBad" class="${!verified ? 'active' : ''}">Не совпадает</button></div>
    ${pending ? `<button class="sheet-item" data-approve>${icon('check')}<span>Одобрить секретный чат</span></button><button class="sheet-item" data-reject><span>Отклонить</span></button>` : ''}
  `, {
    onMount(sheet) {
      sheet.querySelector('#snOk').onclick = () => { localStorage.setItem(verifiedKey, '1'); sheet.querySelector('#snOk').classList.add('active'); sheet.querySelector('#snBad').classList.remove('active'); };
      sheet.querySelector('#snBad').onclick = () => { localStorage.removeItem(verifiedKey); toast('Не совпадает — не пишите секреты, пересоздайте ключи', 'error'); };
      sheet.querySelector('[data-approve]')?.addEventListener('click', async () => {
        try { const { chat: updated } = await api.post(`/api/chats/${chat.id}/secret/approve`, {}); upsertChat(updated); closeSheet(); renderMessages(chat.id); }
        catch (e) { toast(e.message, 'error'); }
      });
      sheet.querySelector('[data-reject]')?.addEventListener('click', async () => {
        try { await api.post(`/api/chats/${chat.id}/secret/reject`, {}); closeSheet(); }
        catch (e) { toast(e.message, 'error'); }
      });
    }
  });
}

/* =============================== app shell =============================== */

function enterApp() {
  $('#authScreen').hidden = true;
  $('#appScreen').hidden = false;
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === state.tab));
  renderTab();
  loadChats();
  connectSocket();
  if (E2EE.can) E2EE.publish().catch(() => {});
  maybeShowOnboarding();
}

function renderTab() {
  const titles = { chats: 'Чаты', people: 'Контакты', channels: 'Каналы', calls: 'Звонки', settings: 'Настройки' };
  $('#viewTitle').textContent = titles[state.tab] || 'Volna';
  const nameEl = document.getElementById('waveAccountName');
  if (nameEl) nameEl.textContent = (state.me?.displayName || 'Вы').split(' ')[0];
  const accountEl = document.getElementById('waveAccount');
  if (accountEl) {
    const firstName = (state.me?.displayName || 'Вы').split(' ')[0];
    accountEl.innerHTML = `${avatar(state.me || { displayName: 'Вы' }, { size: '' })}<span class="name" id="waveAccountName">${esc(firstName)}</span><span class="wave-online-dot"></span>`;
  }
  renderTopActions();
  if (state.tab === 'chats') renderChats();
  else if (state.tab === 'people') renderPeople();
  else if (state.tab === 'channels') renderChannels();
  else if (state.tab === 'calls') renderCalls();
  else renderSettings();
  updateBadges();
}

function renderChannels() {
  const chans = state.chats.filter((c) => c.type === 'channel');
  $('#view').innerHTML = `
    <div class="view-pad">
      <button class="btn" id="newChannelBtn" style="width:100%;margin-bottom:12px">+ Создать канал</button>
      ${chans.length ? `<div class="rows">${chans.map(chatRow).join('')}</div>` : `<div class="empty"><div class="emoji">📣</div><h3>Каналов пока нет</h3><p>Создайте канал, чтобы публиковать посты для участников.</p></div>`}
    </div>`;
  const create = $('#newChannelBtn');
  if (create) create.onclick = async () => {
    const name = await promptSheet({ title: 'Название канала', value: '', ok: 'Создать' });
    if (!name || name.trim().length < 2) return;
    try { const { chat } = await api.post('/api/chats/channel', { title: name.trim() }); upsertChat(chat); renderChannels(); }
    catch (e) { toast(e.message, 'error'); }
  };
  $$('.row[data-chat]').forEach((row) => { row.onclick = () => openChat(Number(row.dataset.chat)); });
}

function setSub(text, cls = '') {
  const el = $('#viewSub');
  el.textContent = text;
  el.className = 'sub ' + cls;
}

function renderTopActions() {
  const host = $('#topbarActions');
  if (state.tab === 'chats') {
    host.innerHTML = `<button class="icon-btn accent" id="newChatBtn" aria-label="Новый чат">${icon('plus')}</button>`;
    $('#newChatBtn').onclick = () => { state.tab = 'people'; $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'people')); renderTab(); };
    setSub(`${state.chats.length} ${plural(state.chats.length, 'чат', 'чата', 'чатов')}`);
  } else if (state.tab === 'people') {
    host.innerHTML = `<button class="icon-btn" id="groupBtn" aria-label="Создать группу">${icon('users')}</button>`;
    $('#groupBtn').onclick = openGroupSheet;
    setSub(state.online.size ? `${state.online.size} в сети` : 'поиск по номеру, почте, нику');
  } else if (state.tab === 'calls') {
    host.innerHTML = '';
    setSub('история звонков');
  } else {
    host.innerHTML = '';
    setSub(state.connected ? 'соединение установлено' : 'подключение…');
  }
}

async function loadChats() {
  try {
    if (state.tab === 'chats' && !state.chats.length) renderChatsSkeleton();
    const { chats } = await api.get('/api/chats');
    state.chats = chats;
    const locked = chats.filter((c) => c.type === 'direct' && c.lastMessage?.enc === 'e2ee.v1');
    if (locked.length) await Promise.all(locked.map((c) => E2EE.decryptMessage(c, c.lastMessage)));
    if (state.tab === 'chats') { renderChats(); renderTopActions(); }
    updateBadges();
    updateChatHeaderStatus();
  } catch (e) {
    if (e.status !== 401) console.warn('chats', e);
  }
}

function updateBadges() {
  const unread = totalUnread();
  const dot = $('[data-badge="chats"]');
  if (dot) dot.classList.toggle('show', unread > 0);
}

function plural(n, one, few, many) {
  const abs = Math.abs(n) % 100;
  const d = abs % 10;
  if (abs > 10 && abs < 20) return many;
  if (d > 1 && d < 5) return few;
  if (d === 1) return one;
  return many;
}

/* ------------------------------- chats list ------------------------------- */

function renderChatsSkeleton() {
  $('#view').innerHTML = `<div class="view-pad">
    <div class="skeleton" style="margin-bottom:8px"></div>
    <div class="skeleton" style="margin-bottom:8px"></div>
    <div class="skeleton" style="margin-bottom:8px"></div>
    <div class="skeleton" style="margin-bottom:8px"></div>
    <div class="skeleton"></div>
  </div>`;
}

function renderChats() {
  const q = chatQuery.toLowerCase();
  const chats = state.chats.filter((c) => c.type !== 'channel' && (!q || (c.title || '').toLowerCase().includes(q) || c.other?.username?.includes(q)));
  const rows = chats.map(chatRow).join('');
  $('#view').innerHTML = `
    <div class="view-pad">
      <div class="searchbox">${icon('search')}<input id="chatSearch" placeholder="Поиск в Волне..." value="${esc(chatQuery)}" autocomplete="off" /></div>
      ${chats.length ? `<div class="rows">${rows}</div>` : emptyChats()}
    </div>`;
  const search = $('#chatSearch');
  search.addEventListener('input', debounce(() => { chatQuery = search.value; renderChats(); const s = $('#chatSearch'); s.focus(); s.setSelectionRange(s.value.length, s.value.length); }, 180));
  $$('.row[data-chat]').forEach((row) => { row.onclick = () => openChat(Number(row.dataset.chat)); });
  const emptyPeople = $('#emptyPeople');
  if (emptyPeople) emptyPeople.onclick = () => $('[data-tab="people"]').click();
}

function emptyChats() {
  return `<div class="empty"><div class="emoji">🌊</div><h3>Пока тихо</h3><p>Найдите человека по номеру телефона, e-mail или нику — и начните разговор.</p>
  <button class="btn small ghost" id="emptyPeople">Найти людей</button></div>`;
}

function chatRow(chat) {
  const last = chat.lastMessage;
  const online = chat.other ? state.online.has(chat.other.id) : false;
  const typing = state.typing.get(chat.id) && state.typing.get(chat.id).until > Date.now();
  const preview = typing ? '<span style="color:var(--a3)">печатает…</span>' : lastPreview(last, chat);
  const unread = chat.unread > 0;
  return `
    <button class="row ${unread ? 'unread' : ''}" data-chat="${chat.id}">
      ${avatar(chat, { online, presence: !!chat.other })}
      <div class="row-main">
        <div class="row-top">
          <span class="row-name">${esc(chat.title)}${chat.type === 'direct' && chat.other?.publicKey ? ' <span class="e2ee-dot" title="Сквозное шифрование">🔒</span>' : ''}${chat.type === 'secret' ? ' <span class="e2ee-dot" title="Секретный чат · E2EE">🔐</span>' : ''}${chat.type === 'group' ? ' <span style="color:var(--muted-2);font-weight:500;font-size:11px">· группа</span>' : ''}${chat.type === 'channel' ? ' <span style="color:var(--muted-2);font-weight:500;font-size:11px">· канал</span>' : ''}</span>
          <span class="row-time">${chat.lastMessage ? fmtLast(chat.lastMessageAt) : ''}</span>
        </div>
        <div class="row-bottom">
          <span class="row-preview">${preview}</span>
          ${unread ? `<span class="badge">${chat.unread > 99 ? '99+' : chat.unread}</span>` : ''}
        </div>
      </div>
    </button>`;
}

function lastPreview(m, chat) {
  if (!m) return '<span class="me">Нет сообщений</span>';
  const own = m.senderId === state.me?.id;
  const prefix = own ? '<span class="me">Вы:</span> ' : (chat.type === 'group' && m.sender ? `<span class="me">${esc(m.sender.displayName.split(' ')[0])}:</span> ` : '');
  if (!m.text && m.attachment) {
    if (m.kind === 'image') return `${prefix}${icon('image')}<span>Фото</span>`;
    if (m.kind === 'voice') return `${prefix}${icon('mic')}<span>Голосовое</span>`;
    if (m.kind === 'file') return `${prefix}${icon('file')}<span>${esc(m.attachment.name || 'Файл')}</span>`;
    if (m.kind === 'call') {
      const st = m.attachment?.status;
      const label = st === 'missed' ? 'Пропущенный звонок' : st === 'declined' ? 'Звонок отклонён' : `Звонок · ${fmtDuration(m.attachment?.duration)}`;
      return `${prefix}${icon('phone')}<span>${esc(label)}</span>`;
    }
  }
  if (m.enc === 'e2ee.v1' && !m._decrypted) return prefix + '🔒 Зашифрованное сообщение';
  if (m.enc === 'e2ee.secret.v1' && !m._decrypted) return prefix + '🔒 Секретное сообщение';
  return prefix + linkify(m.text || '');
}

async function openChat(id) {
  const chat = state.chats.find((c) => c.id === id);
  if (!chat) return;
  state.activeChatId = id;
  state.replyTo = null;
  setReply(null);
  $('#chatName').textContent = chat.type === 'secret' ? '🔐 ' + chat.title : chat.title;
  const av = $('#chatAvatar');
  av.className = `avatar c-${esc(chat.avatarColor)}`;
  av.innerHTML = `<span>${esc(chat.other?.avatarIcon || initials(chat.title))}</span>`;
  updateChatHeaderStatus();
  $('#chatScreen').classList.add('open');
  $('#chatScreen').classList.toggle('secret-chat', chat.type === 'secret');
  $('#chatScreen').classList.toggle('channel-chat', chat.type === 'channel');
  /* secret chat restrictions */
  const secretMode = chat.type === 'secret';
  const channelViewer = chat.type === 'channel' && !['owner', 'admin'].includes(chat.myRole);
  const attachBtn = $('#attachBtn'); if (attachBtn) attachBtn.hidden = secretMode || channelViewer;
  const micBtn = $('#micBtn'); if (micBtn) micBtn.hidden = secretMode || channelViewer;
  const composer = $('#composer'); if (composer) composer.hidden = channelViewer;
  const callBtn = $('#chatCall'); if (callBtn) callBtn.hidden = secretMode;
  const verifyBtn = $('#secretVerify'); if (verifyBtn) verifyBtn.hidden = !secretMode;
  $('#chatScreen').setAttribute('aria-hidden', 'false');
  history.pushState({ chat: id }, '', location.pathname);
  $('#messages').innerHTML = `<div class="skeleton" style="height:52px;margin:8px 40px 8px 0"></div>
    <div class="skeleton" style="height:40px;margin:8px 0 8px 40px"></div>
    <div class="skeleton" style="height:64px;margin:8px 40px 8px 0"></div>`;
  pendingScroll = true;

  if (!state.messages.has(id)) {
    try {
      const { messages, hasMore } = await api.get(`/api/chats/${id}/messages`);
      state.messages.set(id, messages);
      if (hasMore) state.hasMore.add(id);
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  if (state.activeChatId !== id) return;
  const list = state.messages.get(id) || [];
  if (list.some((m) => m.enc === 'e2ee.v1' && !m._decrypted)) {
    await E2EE.decryptList(chat, list);
    fixReplyPreviews(list);
  }
  if (chat.type === 'secret') {
    const secretList = list.filter((m) => m.enc === 'e2ee.secret.v1' && !m._decrypted);
    if (secretList.length && SecretE2EE.isUnlocked()) await secretDecryptList(chat, list);
    else if (secretList.length) {
      for (const m of secretList) { m._decrypted = true; m.text = '🔒 Разблокируйте мастер-пароль'; }
    }
  }
  $('#msgInput').placeholder = chat.type === 'secret'
    ? (SecretE2EE.isUnlocked() && chat.secretState === 'approved' ? 'Секретное сообщение…' : 'Секретный чат недоступен')
    : (chat.type === 'direct' && chat.other?.publicKey && E2EE.can
        ? 'Зашифрованное сообщение…' : 'Сообщение…');
  renderMessages(id);
  markReadActive();
  setTimeout(() => { const input = $('#msgInput'); if (!isMobile()) input.focus(); }, 250);
}

function fixReplyPreviews(list) {
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const m of list) {
    if (m.reply && m.reply.text && m.reply.text.startsWith('🔒')) {
      const r = byId.get(m.reply.id);
      if (r && r.text) m.reply.text = r.text;
    }
  }
}

function closeChat({ noHistory = false } = {}) {
  if (!state.activeChatId) return;
  state.activeChatId = null;
  state.replyTo = null;
  $('#chatScreen').classList.remove('open');
  $('#chatScreen').classList.remove('secret-chat');
  $('#chatScreen').classList.remove('channel-chat');
  const composerReset = $('#composer'); if (composerReset) composerReset.hidden = false;
  $('#chatScreen').setAttribute('aria-hidden', 'true');
  $('#messages').innerHTML = '';
  $('#msgInput').value = '';
  $('#msgInput').style.height = 'auto';
  $('#composer').classList.remove('text-mode');
  sendTyping(false);
  if (!noHistory) history.replaceState({}, '', location.pathname);
  renderTab();
}

function updateChatHeaderStatus() {
  const chat = activeChat();
  const el = $('#chatStatus');
  if (!chat || !el) return;
  const t = state.typing.get(chat.id);
  if (t && t.until > Date.now()) { el.textContent = 'печатает…'; el.className = 'typing'; return; }
  el.className = '';
  if (chat.type === 'group' || chat.type === 'channel') { el.textContent = `${chat.memberCount} ${plural(chat.memberCount, 'участник', 'участника', 'участников')}`; return; }
  const online = chat.other && state.online.has(chat.other.id);
  el.textContent = online ? 'в сети' : fmtSeen(chat.other?.lastSeen, false);
  el.style.color = online ? 'var(--ok)' : '';
}

/* -------------------------------- messages -------------------------------- */

/* 1–3 эмодзи без текста → крупно, без пузыря, время в плашке */
function emojiOnly(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed.length > 32) return false;
  const emojiRe = /^(?:\p{Extended_Pictographic}(?:\uFE0F)?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F)?)*(?:[\u{1F3FB}-\u{1F3FF}])?)$/u;
  let clusters = [];
  try {
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    clusters = [...seg.segment(trimmed)].map((x) => x.segment).filter((x) => x.trim());
  } catch { clusters = [...trimmed].filter((x) => x.trim()); }
  return clusters.length >= 1 && clusters.length <= 3 && clusters.every((c) => emojiRe.test(c.trim()));
}

async function secretDecrypt(chat, m) {
  if (!m || m.enc !== 'e2ee.secret.v1' || m._decrypted) return m;
  const peerPub = chat.other?.secretPublicKey;
  const original = m.text;
  m._decrypted = true;
  if (!SecretE2EE.isUnlocked()) { m.text = '🔒 Разблокируйте мастер-пароль'; return m; }
  if (!peerPub) { m.text = '🔒 Ключ собеседника недоступен'; return m; }
  try { m.text = await SecretE2EE.decryptSecret(peerPub, original); }
  catch { m.text = '🔒 Не удалось расшифровать'; }
  return m;
}
async function secretDecryptList(chat, list) { for (const m of list) await secretDecrypt(chat, m); return list; }

function renderMessages(chatId) {
  const chat = state.chats.find((c) => c.id === chatId);
  const list = state.messages.get(chatId) || [];
  const host = $('#messages');
  if (!chat) return;
  if (!list.length) {
    host.innerHTML = `<div class="empty" style="margin-top:auto;margin-bottom:auto">
      <div class="emoji">${chat.type === 'group' ? '👥' : '👋'}</div>
      <h3>${chat.type === 'group' ? 'Группа создана' : 'Начните разговор'}</h3>
      <p>${chat.type === 'group' ? 'Напишите первое сообщение участникам.' : `Это личный чат с ${esc(chat.title)}. Сообщения видны только вам двоим.`}</p>
    </div>`;
    return;
  }
  let html = '';
  let prev = null;
  for (const m of list) {
    if (!prev || !sameDay(prev.createdAt, m.createdAt)) html += `<div class="date-sep">${fmtDay(m.createdAt)}</div>`;
    const grouped = prev && prev.senderId === m.senderId && m.createdAt - prev.createdAt < 5 * 60e3 && sameDay(prev.createdAt, m.createdAt) && !m.deletedAt;
    html += messageHTML(m, chat, grouped);
    prev = m;
  }
  if (state.typing.get(chatId)?.until > Date.now()) {
    html += `<div class="msg"><div class="avatar" style="visibility:hidden"></div><div class="typing-bubble"><i></i><i></i><i></i></div></div>`;
  }
  host.innerHTML = html;
  bindMessageInteraction();
  if (pendingScroll) { scrollToBottom(host, false); pendingScroll = false; }
}

function messageHTML(m, chat, grouped) {
  const own = m.senderId === state.me?.id;
  const deleted = !!m.deletedAt;
  const showSender = chat.type === 'group' && !own && !grouped;
  const read = chat.peerReadId ? m.id <= chat.peerReadId : false;
  const time = `<span class="txt-time">${fmtTime(m.createdAt)}${own ? icon(read ? 'doublecheck' : 'check') : ''}</span>`;
  const reactions = (m.reactions || []).length
    ? `<div class="reactions">${m.reactions.map((r) => `<button data-emoji="${esc(r.emoji)}" class="${r.mine ? 'mine' : ''}">${esc(r.emoji)}<span>${r.count}</span></button>`).join('')}</div>`
    : '';
  const media = m.kind === 'image' && m.attachment ? ' media' : '';
  const emojiMsg = m.kind === 'text' && emojiOnly(m.text) && !m.reply && !deleted;
  return `
    <div class="msg ${own ? 'own' : ''} ${grouped ? 'grouped' : ''} ${emojiMsg ? 'emoji-msg' : ''}" data-id="${m.id}" data-own="${own ? 1 : 0}">
      ${own ? '' : avatar(m.sender || { displayName: chat.title }, { size: '' })}
      <div class="msg-body">
        <div class="bubble ${media} ${deleted ? 'deleted' : ''} ${m.editedAt ? 'edited' : ''} ${emojiMsg ? 'emoji-bubble' : ''}">
          ${showSender ? `<span class="sender">${esc(m.sender?.displayName || '')}</span>` : ''}
          ${m.reply && !deleted ? `<div class="reply-quote"><strong>${esc(m.reply.senderName)}</strong><span>${esc(m.reply.text)}</span></div>` : ''}
          ${deleted ? `<span class="text">Сообщение удалено</span>${time}` : messageContent(m, time)}
          ${reactions}
        </div>
      </div>
    </div>`;
}

function messageContent(m, time) {
  const a = m.attachment;
  /* emoji-only */
  if (m.kind === 'text' && emojiOnly(m.text) && !m.reply) {
    return `<span class="emoji-large">${esc(m.text.trim())}</span><span class="emoji-time">${time}</span>`;
  }
  if (m.kind === 'image' && a) {
    return `<img class="photo" src="${apiUrl(a.url)}" alt="${esc(a.name || 'фото')}" loading="lazy" data-photo="${apiUrl(a.url)}" />${m.text ? `<span class="text">${linkify(m.text)}</span>` : ''}${time}`;
  }
  if (m.kind === 'voice' && a) {
    const bars = Array.from({ length: 22 }, (_, i) => `<i style="height:${28 + ((i * 37) % 62)}%"></i>`).join('');
    return `<div class="voice" data-voice="${apiUrl(a.url)}" data-dur="${a.duration || 0}">
      <button data-play aria-label="Воспроизвести">${icon('play')}</button>
      <div class="wave">${bars}</div><span class="dur">${fmtDuration(a.duration)}</span></div>${time}`;
  }
  if (m.kind === 'file' && a) {
    return `<a class="file-card" href="${apiUrl(a.url)}" target="_blank" rel="noopener">${icon('file')}<span class="file-meta"><b>${esc(a.name || 'Файл')}</b><small>${fmtSize(a.size)}</small></span></a>${time}`;
  }
  if (m.kind === 'call' && a) {
    const st = a.status;
    const label = st === 'missed' ? 'Пропущенный' : st === 'declined' ? 'Отклонён' : st === 'ended' ? 'Завершён' : 'Звонок';
    const dur = a.duration ? fmtDuration(a.duration) : '';
    return `<div class="call-card"><div class="cc-icon">${icon(st === 'missed' || st === 'declined' ? 'callout' : 'callin')}</div>
      <div class="cc-text"><b>Голосовой звонок</b><span>${label}${dur ? ` · ${dur}` : ''}</span></div></div>${time}`;
  }
  return `<span class="text">${linkify(m.text)}</span>${time}`;
}

/* -------------------------- message interactions -------------------------- */

function bindMessageInteraction() {
  const host = $('#messages');
  let pressTimer = null;
  let startX = 0, startY = 0;

  host.onpointerdown = (e) => {
    const msg = e.target.closest('.msg');
    if (!msg || e.target.closest('button, a, img')) return;
    startX = e.clientX; startY = e.clientY;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      haptic(12);
      openMessageSheet(Number(msg.dataset.id));
    }, 430);
  };
  const cancel = (e) => {
    if (e.type === 'pointermove' && (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10)) clearTimeout(pressTimer);
    if (e.type === 'pointerup') clearTimeout(pressTimer);
  };
  host.onpointermove = cancel;
  host.onpointerup = cancel;
  host.onpointercancel = cancel;
  host.oncontextmenu = (e) => {
    const msg = e.target.closest('.msg');
    if (!msg) return;
    e.preventDefault();
    openMessageSheet(Number(msg.dataset.id));
  };

  host.onclick = (e) => {
    const photo = e.target.closest('[data-photo]');
    if (photo) return openPhoto(photo.dataset.photo, photo.alt);
    const emoji = e.target.closest('[data-emoji]');
    if (emoji) {
      const msg = emoji.closest('.msg');
      toggleReaction(Number(msg.dataset.id), emoji.dataset.emoji);
      return;
    }
    const play = e.target.closest('[data-play]');
    if (play) {
      const voice = play.closest('.voice');
      playVoice(voice, play);
    }
  };

  host.onscroll = () => {
    const btn = $('#scrollBottom');
    btn.hidden = isNearBottom(host, 240);
    if (host.scrollTop < 40 && state.activeChatId && state.hasMore.has(state.activeChatId)) loadOlder(state.activeChatId);
  };
}

async function loadOlder(chatId) {
  state.hasMore.delete(chatId);
  const list = state.messages.get(chatId) || [];
  const oldest = list[0]?.id;
  if (!oldest) return;
  const host = $('#messages');
  const prevHeight = host.scrollHeight;
  try {
    const { messages, hasMore } = await api.get(`/api/chats/${chatId}/messages?before=${oldest}`);
    if (messages.length) {
      state.messages.set(chatId, [...messages, ...list]);
      renderMessages(chatId);
      requestAnimationFrame(() => { host.scrollTop = host.scrollHeight - prevHeight; });
    }
    if (hasMore) state.hasMore.add(chatId);
  } catch {}
}

function openMessageSheet(id) {
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  const msg = (state.messages.get(state.activeChatId) || []).find((m) => m.id === id);
  if (!msg || !chat) return;
  const own = msg.senderId === state.me.id;
  const emojis = ['❤️', '🔥', '😂', '👍', '🥹', '⚡️'];
  const actions = [
    `<button class="sheet-item" data-act="reply">${icon('reply')}<span>Ответить</span></button>`,
    msg.kind === 'text' && !msg.deletedAt ? `<button class="sheet-item" data-act="copy">${icon('copy')}<span>Копировать текст</span></button>` : '',
    msg.kind === 'text' && own && !msg.deletedAt ? `<button class="sheet-item" data-act="edit">${icon('edit')}<span>Изменить</span></button>` : '',
    own && !msg.deletedAt ? `<button class="sheet-item danger" data-act="delete">${icon('trash')}<span>Удалить</span></button>` : '',
  ].join('');
  openSheet(`
    <div class="emoji-row">${emojis.map((e) => `<button data-emoji="${e}">${e}</button>`).join('')}</div>
    ${actions}
  `, {
    onMount(sheet) {
      sheet.addEventListener('click', async (e) => {
        const em = e.target.closest('[data-emoji]');
        if (em) { closeSheet(); return toggleReaction(id, em.dataset.emoji); }
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (!act) return;
        closeSheet();
        if (act === 'reply') setReply(msg);
        if (act === 'copy') { try { await navigator.clipboard.writeText(msg.text || ''); toast('Скопировано'); } catch { toast('Не удалось скопировать', 'error'); } }
        if (act === 'edit') editMessage(msg);
        if (act === 'delete') {
          if (await confirmSheet({ title: 'Удалить сообщение?', text: 'Оно исчезнет у всех участников.', ok: 'Удалить', danger: true })) {
            try { await api.del(`/api/messages/${msg.id}`); } catch (err) { toast(err.message, 'error'); }
          }
        }
      });
    },
  });
}

async function toggleReaction(id, emoji) {
  try { await api.post(`/api/messages/${id}/reactions`, { emoji }); haptic(6); }
  catch (e) { toast(e.message, 'error'); }
}

function openPhoto(url, alt = '') {
  openSheet(`<div style="padding: 6px 8px 10px"><img src="${url}" alt="${esc(alt)}" style="width:100%;border-radius:18px;display:block" /></div>
    <button class="sheet-item" data-close>${icon('close')}<span>Закрыть</span></button>`, {
    onMount(sheet) { sheet.querySelector('[data-close]').onclick = closeSheet; },
  });
}

function playVoice(container, button) {
  const src = container.dataset.voice;
  if (!voiceAudio) {
    voiceAudio = new Audio();
    voiceAudio.addEventListener('ended', () => {
      if (voiceBtn) voiceBtn.innerHTML = icon('play');
      voiceBtn = null;
    });
  }
  if (voiceBtn === button && !voiceAudio.paused) {
    voiceAudio.pause();
    button.innerHTML = icon('play');
    return;
  }
  if (voiceBtn && voiceBtn !== button) voiceBtn.innerHTML = icon('play');
  voiceBtn = button;
  voiceAudio.src = src;
  voiceAudio.play().then(() => { button.innerHTML = icon('pause'); }).catch(() => toast('Не удалось воспроизвести', 'error'));
  voiceAudio.onended = () => { button.innerHTML = icon('play'); voiceBtn = null; };
}

/* -------------------------------- composer -------------------------------- */

function onComposeInput() {
  const input = $('#msgInput');
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  $('#composer').classList.toggle('text-mode', input.value.trim().length > 0);
  sendTyping(input.value.trim().length > 0);
}

function setReply(msg) {
  if (msg && activeChat()?.type === 'secret') { toast('Ответы в секретном чате отключены'); return; }
  state.replyTo = msg;
  const bar = $('#replyBar');
  if (!msg) { bar.hidden = true; return; }
  bar.hidden = false;
  $('#replyName').textContent = msg.sender?.displayName || (msg.senderId === state.me.id ? 'Вы' : 'Сообщение');
  $('#replyText').textContent = msg.text || (msg.kind === 'image' ? 'Фото' : msg.kind === 'voice' ? 'Голосовое' : 'Вложение');
  $('#msgInput').focus();
}

async function editMessage(msg) {
  const value = await promptSheet({ title: 'Изменить сообщение', value: msg.text, ok: 'Сохранить', multiline: true });
  if (value === null || !value) return;
  try {
    let payload = value;
    let encFlag = null;
    const chat = activeChat();
    if (chat?.type === 'secret') {
      if (!SecretE2EE.isUnlocked()) { renderMasterKey(); return; }
      const peerPub = chat.other?.secretPublicKey;
      if (!peerPub) throw new Error('Ключ собеседника недоступен');
      const encrypted = await SecretE2EE.encryptSecret(peerPub, value); // throws, no plaintext
      payload = encrypted; encFlag = 'e2ee.secret.v1';
    } else if (chat?.type === 'direct' && (msg.enc === 'e2ee.v1' || chat.other?.publicKey)) {
      const encrypted = await E2EE.encryptMessage(chat, value);
      if (encrypted) { payload = encrypted; encFlag = 'e2ee.v1'; }
    }
    await api.patch(`/api/messages/${msg.id}`, { text: payload, enc: encFlag });
  } catch (e) { toast(e.message, 'error'); }
}

async function sendCurrent() {
  const input = $('#msgInput');
  const text = input.value.trim();
  if (!text || !state.activeChatId) return;
  if (state.editing) return;
  input.value = '';
  input.style.height = 'auto';
  $('#composer').classList.remove('text-mode');
  const replyTo = state.replyTo?.id || null;
  setReply(null);
  sendTyping(false);
  await sendMessage({ kind: 'text', text, replyTo });
}

async function sendMessage({ kind, text = '', attachment = null, replyTo = null }) {
  const chatId = state.activeChatId;
  if (!chatId) return;
  const chat = state.chats.find((c) => c.id === chatId);
  const temp = {
    id: -Date.now(),
    chatId,
    senderId: state.me.id,
    sender: { id: state.me.id, displayName: state.me.displayName, avatarColor: state.me.avatarColor },
    kind, text, attachment, replyTo: replyTo || null,
    reply: replyTo ? (() => { const r = (state.messages.get(chatId) || []).find((m) => m.id === replyTo); return r ? { id: r.id, text: r.text, senderName: r.sender?.displayName || 'Вы' } : null; })() : null,
    createdAt: Date.now(),
    reactions: [],
    pending: true,
  };
  const list = state.messages.get(chatId) || [];
  list.push(temp);
  state.messages.set(chatId, list);
  const host = $('#messages');
  const wasNear = isNearBottom(host, 240);
  renderMessages(chatId);
  if (wasNear) scrollToBottom(host);

  /* ---------- Секретный чат: только E2EE-текст, никакого plaintext fallback ---------- */
  if (chat?.type === 'secret') {
    const rollbackTemp = () => { state.messages.set(chatId, (state.messages.get(chatId) || []).filter((m) => m.id !== temp.id)); renderMessages(chatId); };
    if (kind !== 'text') { rollbackTemp(); toast('В секретном чате пока только текст', 'error'); return; }
    if (!SecretE2EE.isUnlocked()) { rollbackTemp(); renderMasterKey(); return; }
    if (chat.secretState !== 'approved') { rollbackTemp(); toast('Секретный чат ещё не одобрен вторым участником', 'error'); return; }
    const peerPub = chat.other?.secretPublicKey;
    if (!peerPub) { rollbackTemp(); toast('Ключ собеседника недоступен', 'error'); return; }
    try {
      const encrypted = await SecretE2EE.encryptSecret(peerPub, text);
      if (!encrypted || !/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(encrypted)) throw new Error('Не удалось зашифровать');
      const res = await api.post(`/api/chats/${chatId}/messages`, { kind: 'text', text: encrypted, attachment: null, replyTo: null, enc: 'e2ee.secret.v1' });
      const msg = res.message;
      try { msg.text = await SecretE2EE.decryptSecret(peerPub, encrypted); msg._decrypted = true; } catch { msg.text = '🔒'; }
      state.messages.set(chatId, (state.messages.get(chatId) || []).filter((m) => m.id !== temp.id));
      upsertMessage(chatId, msg);
      if (state.activeChatId === chatId) renderMessages(chatId);
      loadChats();
    } catch (e) { rollbackTemp(); toast(e.message || 'Не удалось отправить', 'error'); }
    return;
  }

  try {
    let wireText = text;
    let encFlag = null;
    if (kind === 'text' && text && chat?.type === 'direct' && chat.other?.publicKey) {
      const encrypted = await E2EE.encryptMessage(chat, text).catch(() => null);
      if (encrypted) { wireText = encrypted; encFlag = 'e2ee.v1'; }
    }
    const res = await api.post(`/api/chats/${chatId}/messages`, { kind, text: wireText, attachment, replyTo, enc: encFlag });
    await E2EE.decryptMessage(chat, res.message);
    state.messages.set(chatId, (state.messages.get(chatId) || []).filter((m) => m.id !== temp.id));
    upsertMessage(chatId, res.message);
    if (state.activeChatId === chatId) renderMessages(chatId);
    loadChats();
  } catch (e) {
    state.messages.get(chatId)?.forEach((m) => { if (m.id === temp.id) m.failed = true; });
    if (state.activeChatId === chatId) renderMessages(chatId);
    toast(e.message, 'error');
  }
}

/* ------------------------------- attachments ------------------------------ */

function openAttachSheet() {
  openSheet(`
    <div class="sheet-title">Прикрепить</div>
    <button class="sheet-item" data-pick="image">${icon('image')}<span>Фото</span></button>
    <button class="sheet-item" data-pick="file">${icon('file')}<span>Файл</span></button>
  `, {
    onMount(sheet) {
      sheet.querySelectorAll('[data-pick]').forEach((b) => {
        b.onclick = () => {
          closeSheet();
          if (b.dataset.pick === 'image') $('#imageInput').click();
          else $('#fileInput').click();
        };
      });
    },
  });
}

async function uploadAndSend(file, kind) {
  if (file.size > 30 * 1024 * 1024) return toast('Файл больше 30 МБ', 'error');
  toast('Загрузка файла…');
  try {
    const up = await api.upload(file);
    const attachment = { url: up.url, name: up.name, size: up.size, mime: up.mime };
    await sendMessage({ kind: up.isImage ? 'image' : kind, attachment, text: '' });
  } catch (e) {
    toast(e.message, 'error');
  }
}

function startRecording() {
  if (state.recording) return;
  if (!navigator.mediaDevices?.getUserMedia) return toast('Запись недоступна', 'error');
  navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    recChunks = [];
    recStarted = Date.now();
    state.recording = true;
    recorder.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
    };
    recorder.start();
    haptic(15);
    $('#recState').hidden = false;
    $('#msgInput').style.opacity = '0';
    $('#micBtn').classList.add('recording');
    $('#micBtn').innerHTML = icon('stop');
    clearInterval(recTimer);
    recTimer = setInterval(() => {
      $('#recTime').textContent = fmtDuration((Date.now() - recStarted) / 1000);
    }, 250);
  }).catch((e) => {
    toast(e?.name === 'NotAllowedError' ? 'Разрешите доступ к микрофону' : 'Микрофон недоступен', 'error');
  });
}

async function stopRecording(send) {
  if (!state.recording || !recorder) return;
  const duration = Math.round((Date.now() - recStarted) / 1000);
  const rec = recorder;
  const stream = rec.stream;
  recorder = null;
  state.recording = false;
  clearInterval(recTimer);
  $('#recState').hidden = true;
  $('#msgInput').style.opacity = '1';
  $('#micBtn').classList.remove('recording');
  $('#micBtn').innerHTML = icon('mic');

  const stopped = new Promise((resolve) => { rec.onstop = resolve; rec.stop(); });
  await stopped;

  if (!send || duration < 1 || !recChunks.length) {
    return;
  }
  const blob = new Blob(recChunks, { type: rec.mimeType || 'audio/webm' });
  recChunks = [];
  const file = new File([blob], `voice-${Date.now()}.webm`, { type: blob.type });
  try {
    toast('Отправка голосового…');
    const up = await api.upload(file);
    await sendMessage({
      kind: 'voice',
      attachment: { url: up.url, name: up.name, size: up.size, mime: up.mime, duration },
    });
  } catch (e) { toast(e.message, 'error'); }
}

/* --------------------------------- people --------------------------------- */

async function renderPeople() {
  $('#view').innerHTML = `
    <div class="view-pad">
      <div class="searchbox">${icon('search')}<input id="peopleSearch" placeholder="Имя, @ник, номер или почта" value="${esc(peopleQuery)}" autocomplete="off" /></div>
      <div id="peopleList"><div class="skeleton" style="margin-bottom:8px"></div><div class="skeleton"></div></div>
    </div>`;
  const input = $('#peopleSearch');
  input.addEventListener('input', debounce(() => { peopleQuery = input.value; loadPeople(); }, 260));
  if (isMobile()) {
    input.addEventListener('input', () => { peopleQuery = input.value; loadPeople(); });
  }
  loadPeople();
}

async function loadPeople() {
  try {
    const { users, online } = await api.get(`/api/users?q=${encodeURIComponent(peopleQuery)}`);
    state.online = new Set(online);
    state.users = users;
    const host = $('#peopleList');
    if (!host) return;
    host.innerHTML = users.length
      ? `<div class="rows">${users.map(userRow).join('')}</div>`
      : `<div class="empty"><div class="emoji">🔍</div><h3>Никого не нашли</h3><p>Попробуйте номер телефона, e-mail или @ник.</p></div>`;
    host.querySelectorAll('.row[data-user]').forEach((row) => {
      row.onclick = () => startDirectChat(Number(row.dataset.user));
    });
    host.querySelectorAll('.secret-start[data-secret]').forEach((btn) => {
      btn.onclick = (e) => { e.stopPropagation(); startSecretChat(Number(btn.dataset.secret)); };
    });
    setSub(state.online.size ? `${state.online.size} в сети` : 'поиск по номеру, почте, нику');
  } catch (e) { toast(e.message, 'error'); }
}

function userRow(u) {
  const online = state.online.has(u.id);
  const secondary = u.phone || u.email || '';
  return `<div class="user-row-wrap"><button class="row" data-user="${u.id}">
    ${avatar(u, { online, presence: true })}
    <div class="row-main">
      <div class="row-top"><span class="row-name">${esc(u.displayName)}</span>${online ? '<span class="row-time online-txt">в сети</span>' : ''}</div>
      <div class="row-bottom"><span class="row-preview">@${esc(u.username)}${secondary ? ' · ' + esc(secondary) : ''}</span></div>
    </div>
  </button><button class="secret-start" data-secret="${u.id}" title="Начать секретный чат" aria-label="Секретный чат">🔒</button></div>`;
}

async function startDirectChat(userId) {
  try {
    const { chat } = await api.post('/api/chats', { userId });
    upsertChat(chat);
    state.tab = 'chats';
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'chats'));
    renderTab();
    openChat(chat.id);
  } catch (e) { toast(e.message, 'error'); }
}

function openGroupSheet() {
  api.get('/api/users').then(({ users }) => {
    const selected = new Set();
    openSheet(`
      <div class="sheet-title">Новая группа</div>
      <div class="field" style="padding:0 12px 12px">
        <input id="groupTitle" placeholder="Название группы" />
      </div>
      <div class="sheet-title" style="padding-top:0">Участники</div>
      <div style="max-height:38dvh;overflow-y:auto;padding:0 6px">
        ${users.map((u) => `<button class="sheet-item" data-member="${u.id}">
          <span class="avatar sm c-${esc(u.avatarColor)}"><span>${esc(initials(u.displayName))}</span></span>
          <span style="flex:1">${esc(u.displayName)}</span><span class="check" hidden>✓</span></button>`).join('') || '<p style="padding:10px;color:var(--muted)">Нет других пользователей</p>'}
      </div>
      <button class="sheet-item" data-create>${icon('check')}<span>Создать группу</span></button>
    `, {
      onMount(sheet) {
        sheet.querySelectorAll('[data-member]').forEach((b) => {
          b.onclick = () => {
            const id = Number(b.dataset.member);
            if (selected.has(id)) { selected.delete(id); b.querySelector('.check').hidden = true; }
            else { selected.add(id); b.querySelector('.check').hidden = false; }
          };
        });
        sheet.querySelector('[data-create]').onclick = async () => {
          const title = sheet.querySelector('#groupTitle').value.trim();
          if (title.length < 2) return toast('Введите название группы', 'error');
          try {
            const { chat } = await api.post('/api/chats/group', { title, memberIds: [...selected] });
            closeSheet();
            upsertChat(chat);
            state.tab = 'chats';
            $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'chats'));
            renderTab();
            openChat(chat.id);
          } catch (e) { toast(e.message, 'error'); }
        };
      },
    });
  }).catch((e) => toast(e.message, 'error'));
}

/* ---------------------------------- calls --------------------------------- */

async function renderCalls() {
  $('#view').innerHTML = `<div class="view-pad"><div class="skeleton"></div><div class="skeleton" style="margin-top:8px"></div></div>`;
  try {
    const { calls } = await api.get('/api/calls');
    state.calls = calls;
    if (!calls.length) {
      $('#view').innerHTML = `<div class="empty"><div class="emoji">📞</div><h3>Звонков пока нет</h3><p>Откройте личный чат и нажмите на трубку — звонок бесплатный и без ограничений.</p></div>`;
      return;
    }
    $('#view').innerHTML = `<div class="view-pad"><div class="rows">${calls.map(callRow).join('')}</div></div>`;
  } catch (e) { toast(e.message, 'error'); }
}

function callRow(c) {
  const missed = c.status === 'missed' || c.status === 'declined';
  const time = c.startedAt ? fmtLast(c.startedAt) : '';
  const extra = c.duration ? fmtDuration(c.duration) : missed ? 'пропущен' : 'без ответа';
  return `<div class="row">
    <div class="avatar c-${esc(c.peerColor || 'aurora')}"><span>${esc(initials(c.peerName))}</span></div>
    <div class="row-main">
      <div class="row-top"><span class="row-name">${esc(c.peerName)}</span><span class="row-time">${time}</span></div>
      <div class="row-bottom"><span class="row-preview" style="${missed ? 'color:var(--danger)' : ''}">${icon(missed ? 'callout' : 'callin')} ${esc(extra)}</span></div>
    </div>
  </div>`;
}

/* --------------------------------- profile -------------------------------- */

/* ------------------------------- privacy ------------------------------- */

function renderPrivacySheet() {
  const me = state.me || {};
  const toggle = (id, label, checked) => `
    <label class="field check" style="display:flex;align-items:center;gap:10px;padding:0 12px 8px">
      <input type="checkbox" id="${id}" ${checked ? 'checked' : ''} style="width:18px;height:18px" />
      <span>${label}</span>
    </label>`;
  openSheet(`
    <div class="sheet-title">Приватность</div>
    ${toggle('privHideOnline', 'Скрывать статус «онлайн»', me.hideOnline)}
    ${toggle('privHideLastSeen', 'Скрывать время последнего посещения', me.hideLastSeen)}
    ${toggle('privHideTyping', 'Скрывать индикатор набора', me.hideTyping)}
    ${toggle('privHideRead', 'Скрывать, что сообщения прочитаны', me.hideRead)}
    <button class="sheet-item" data-save>${icon('check')}<span>Сохранить</span></button>
  `, {
    onMount(sheet) {
      sheet.querySelector('[data-save]').onclick = async () => {
        closeSheet();
        await updateMe({
          hideOnline: sheet.querySelector('#privHideOnline').checked,
          hideLastSeen: sheet.querySelector('#privHideLastSeen').checked,
          hideTyping: sheet.querySelector('#privHideTyping').checked,
          hideRead: sheet.querySelector('#privHideRead').checked,
        });
      };
    }
  });
}

/* ------------------------------- secret keyring ------------------------------- */

async function publishSecretKey() {
  const pub = SecretE2EE.publicKey();
  const kid = SecretE2EE.keyId();
  if (!pub || !kid) return null;
  const { user } = await api.post('/api/secret/key', { publicKey: pub, keyId: kid });
  if (user) setMe({ ...state.me, ...user });
  return kid;
}

function renderMasterKey(after = null) {
  openSheet(`
    <div class="sheet-title">🔐 Мастер-пароль секретного чата</div>
    <p class="hint" style="padding:2px 14px 12px">Отдельный ECDH P-256 ключ, зашифрованный на этом устройстве.
      PBKDF2-SHA256 · ${210000} итераций. Без мастер-пароля не восстановить. Сервер видит только открытый ключ.</p>
    <div class="field" style="padding:0 12px 10px">
      <input id="mkPass" type="password" placeholder="Мастер-пароль (минимум 4 символа)" autocomplete="current-password" />
    </div>
    <div class="err" id="mkErr" style="padding:0 14px"></div>
    <button class="sheet-item" id="mkUnlock">${icon('check')}<span>Разблокировать / создать</span></button>
    ${SecretE2EE.isUnlocked() ? `<button class="sheet-item" id="mkLock"><span>Заблокировать</span></button>` : ''}
  `, {
    onMount(sheet) {
      sheet.querySelector('#mkUnlock').onclick = async () => {
        const pw = sheet.querySelector('#mkPass').value;
        const err = sheet.querySelector('#mkErr');
        try {
          await SecretE2EE.unlock(state.me?.id || 'anon', pw);
          await publishSecretKey();
          closeSheet();
          toast('Защищённый keyring разблокирован');
          if (after) await after();
        } catch (e) { err.textContent = e.message; }
      };
      sheet.querySelector('#mkLock')?.addEventListener('click', () => { SecretE2EE.lock(); closeSheet(); toast('Заблокировано'); });
    }
  });
}

async function startSecretChat(userId) {
  if (!SecretE2EE.isUnlocked()) { renderMasterKey(() => startSecretChat(userId)); return; }
  try {
    const { chat } = await api.post('/api/chats/secret', { userId });
    upsertChat(chat);
    state.tab = 'chats';
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'chats'));
    renderTab();
    await openChat(chat.id);
  } catch (e) { toast(e.message, 'error'); }
}

async function renderSettings() {
  const me = state.me;
  const online = state.connected;
  $('#view').innerHTML = `
    <div class="view-pad">
      <div class="glass profile-card">
        ${avatar(me, { size: 'lg' })}
        <h3>${esc(me.displayName)}</h3>
        <div class="handle">@${esc(me.username)}</div>
        <p class="bio">${me.bio ? esc(me.bio) : 'Расскажите о себе — это увидят собеседники.'}</p>
        <div class="stats">
          <div><b>${state.chats.length}</b><span>${plural(state.chats.length, 'чат', 'чата', 'чатов')}</span></div>
          <div><b>${state.online.size}</b><span>в сети</span></div>
          <div><b>${state.connected ? '•' : '—'}</b><span>сервер</span></div>
        </div>
      </div>
      <div class="list-card glass">
        <button class="list-item" data-set="name"><span class="li-icon">${icon('edit')}</span><span class="li-text"><b>Имя</b><span>${esc(me.displayName)}</span></span></button>
        <button class="list-item" data-set="username"><span class="li-icon">${icon('users')}</span><span class="li-text"><b>Ник</b><span>@${esc(me.username)}</span></span></button>
        <button class="list-item" data-set="bio"><span class="li-icon">${icon('chat')}</span><span class="li-text"><b>О себе</b><span>${esc(me.bio || 'не заполнено')}</span></span></button>
        <button class="list-item" data-set="color"><span class="li-icon">${icon('image')}</span><span class="li-text"><b>Аватар</b><span>цвет градиента</span></span></button>
        <button class="list-item" data-set="avatar-icon"><span class="li-icon">${esc(me.avatarIcon || '✨')}</span><span class="li-text"><b>Иконка</b><span>${me.avatarIcon ? esc(me.avatarIcon) : 'эмодзи рядом с именем'}</span></span></button>
        <button class="list-item" data-set="privacy"><span class="li-icon">${icon('lock')}</span><span class="li-text"><b>Приватность</b><span>онлайн · был(а) · печатает · прочитано</span></span></button>
        <button class="list-item" data-set="secret-keyring"><span class="li-icon">🔐</span><span class="li-text"><b>Секретный chat keyring</b><span>${SecretE2EE.isUnlocked() ? `разблокирован · ${esc(SecretE2EE.keyId() || '')}` : 'мастер-пароль · PBKDF2 210k · P-256'}</span></span></button>
        <button class="list-item" data-set="scheme"><span class="li-icon">${icon('image')}</span><span class="li-text"><b>Тема</b><span>${(localStorage.getItem('volna.theme') || 'wave-dark') === 'wave-light' ? 'светлая' : 'тёмная / стиль'} · переключить</span></span></button>
        <button class="list-item" data-set="style"><span class="li-icon">${icon('brush')}</span><span class="li-text"><b>Стиль</b><span>${esc((THEMES.find((t) => t.id === (localStorage.getItem('volna.theme') || 'wave-dark')) || THEMES[0]).name)} · сменить</span></span></button>
        <div class="list-item" style="cursor:default"><span class="li-icon">${icon('lock')}</span><span class="li-text"><b>Сквозное шифрование</b><span>личные чаты · ключи только на устройствах</span></span><span style="margin-left:auto;font-size:10px;letter-spacing:.1em;color:var(--ok);text-transform:uppercase">${E2EE.can ? 'вкл' : 'нет'}</span></div>
        <button class="list-item" data-set="server"><span class="li-icon">${icon('settings')}</span><span class="li-text"><b>Сервер</b><span>${esc(CONFIG.server || 'не задан')}</span></span></button>
        <button class="list-item" data-set="test"><span class="li-icon">${icon('clock')}</span><span class="li-text"><b>Соединение</b><span>${online ? 'всё работает' : 'нет связи'}</span></span></button>
      </div>
      <div class="list-card glass">
        <button class="list-item" data-set="logout"><span class="li-icon" style="color:var(--danger)">${icon('logout')}</span><span class="li-text"><b>Выйти</b><span>сменить аккаунт</span></span></button>
      </div>
      <p class="center" style="color:var(--muted-2);font-size:11px;line-height:1.7;padding:10px 0 20px">
        Volna · 1.0 · иммерсивный мессенджер<br>звонки идут напрямую (WebRTC), личные чаты — со сквозным шифрованием
      </p>
    </div>`;

  $('#view').onclick = async (e) => {
    const btn = e.target.closest('[data-set]');
    if (!btn) return;
    const kind = btn.dataset.set;
    if (kind === 'name') {
      const v = await promptSheet({ title: 'Ваше имя', value: me.displayName, ok: 'Сохранить' });
      if (v) updateMe({ displayName: v });
    }
    if (kind === 'username') {
      const v = await promptSheet({ title: 'Ник', label: 'a-z, 0-9, _', value: me.username, ok: 'Сохранить' });
      if (v) updateMe({ username: v });
    }
    if (kind === 'bio') {
      const v = await promptSheet({ title: 'О себе', value: me.bio, ok: 'Сохранить', multiline: true });
      if (v !== null) updateMe({ bio: v });
    }
    if (kind === 'color') openColorSheet();
    if (kind === 'avatar-icon') {
      const v = await promptSheet({ title: 'Иконка рядом с именем', label: 'один эмодзи', value: me.avatarIcon || '', ok: 'Сохранить' });
      if (v !== null) updateMe({ avatarIcon: v });
    }
    if (kind === 'privacy') renderPrivacySheet();
    if (kind === 'secret-keyring') renderMasterKey();
    if (kind === 'scheme') {
      const cur = localStorage.getItem('volna.theme') || 'wave-dark';
      applyTheme(cur === 'wave-light' ? 'wave-dark' : 'wave-light'); // toggle dark/light
      renderSettings();
    }
    if (kind === 'style') openThemeSheet();
    if (kind === 'server') openServerSheet();
    if (kind === 'test') {
      const ok = await serverReachable();
      if (ok) {
        const { chats } = await api.get('/api/chats');
        toast(`Сервер отвечает · чатов: ${chats.length}`);
        state.connected = socket?.readyState === 1;
        renderSettings();
      } else toast('Сервер не отвечает', 'error');
    }
    if (kind === 'logout') {
      if (await confirmSheet({ title: 'Выйти из аккаунта?', text: 'История сообщений останется на сервере.', ok: 'Выйти', danger: true })) {
        logout();
      }
    }
  };
}

function openColorSheet() {
  const colors = ['aurora', 'sunset', 'ocean', 'violet', 'lime', 'candy', 'ember', 'mint'];
  openSheet(`
    <div class="sheet-title">Цвет аватара</div>
    <div class="color-grid">
      ${colors.map((c) => `<button class="color-chip c-${c} ${state.me.avatarColor === c ? 'active' : ''}" data-color="${c}" aria-label="${c}"></button>`).join('')}
    </div>
    <div style="height:14px"></div>
  `, {
    onMount(sheet) {
      sheet.querySelectorAll('[data-color]').forEach((b) => {
        b.onclick = () => { updateMe({ avatarColor: b.dataset.color }); closeSheet(); };
      });
    },
  });
}

async function updateMe(patch) {
  try {
    const { user } = await api.patch('/api/me', patch);
    setMe(user);
    renderSettings();
    toast('Сохранено');
  } catch (e) { toast(e.message, 'error'); }
}

function openServerSheet() {
  openSheet(`
    <div class="sheet-title">Адрес сервера</div>
    <p style="padding: 2px 14px 12px; color: var(--muted); font-size: 12.5px; line-height: 1.55">
      Укажите адрес вашего сервера Volna, например <b style="color:var(--ink-soft)">http://192.168.1.10:8787</b> или адрес из бесплатного туннеля.
    </p>
    <div class="field" style="padding: 0 12px 12px">
      <input id="serverInput" placeholder="http://192.168.1.10:8787" value="${esc(CONFIG.server || '')}" />
    </div>
    <button class="sheet-item" data-save>${icon('check')}<span>Сохранить и подключиться</span></button>
    <button class="sheet-item" data-reset>${icon('close')}<span>Сбросить</span></button>
  `, {
    onMount(sheet) {
      sheet.querySelector('[data-save]').onclick = async () => {
        const value = sheet.querySelector('#serverInput').value.trim();
        if (!/^https?:\/\/.+/i.test(value)) return toast('Адрес должен начинаться с http:// или https://', 'error');
        setServer(value);
        closeSheet();
        toast('Проверяю сервер…');
        const ok = await serverReachable();
        if (!ok) return toast('Сервер не отвечает по этому адресу', 'error');
        toast('Сервер доступен');
        disconnectSocket();
        connectSocket();
        loadChats();
        if ($('#appScreen').hidden) renderAuthIdentifier();
        else renderSettings();
      };
      sheet.querySelector('[data-reset]').onclick = () => {
        clearServer();
        closeSheet();
        disconnectSocket();
        toast('Адрес сброшен');
        if (!$('#appScreen').hidden) renderSettings(); else renderAuthIdentifier();
      };
    },
  });
}

function logout() {
  disconnectSocket();
  setToken('');
  localStorage.removeItem('volna.me');
  state.me = null;
  state.chats = [];
  state.messages.clear();
  state.activeChatId = null;
  showAuth();
  renderAuthIdentifier();
}

/* --------------------------------- socket --------------------------------- */

function connectSocket() {
  disconnectSocket();
  const token = getToken();
  if (!token) return;
  try {
    socket = new WebSocket(wsUrl(token));
  } catch {
    scheduleReconnect();
    return;
  }
  socket.onopen = () => {
    reconnectDelay = 800;
    state.connected = true;
    clearInterval(heartbeat);
    heartbeat = setInterval(() => wsSend({ type: 'ping' }), 25e3);
    if (state.tab === 'settings') renderSettings();
    if (activeChat()) updateChatHeaderStatus();
  };
  socket.onclose = () => {
    state.connected = false;
    clearInterval(heartbeat);
    if (callManager.isBusy()) { callManager.cleanup(); callManager.hideOverlay(); toast('Звонок прерван', 'error'); }
    if (getToken()) scheduleReconnect();
  };
  socket.onerror = () => {};
  socket.onmessage = (e) => {
    let data;
    try { data = JSON.parse(e.data); } catch { return; }
    handleSocket(data).catch((err) => console.warn('socket handler', err));
  };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    if (getToken() && (!socket || socket.readyState > 1)) {
      connectSocket();
      reconnectDelay = Math.min(reconnectDelay * 1.7, 15000);
    }
  }, reconnectDelay);
}

function disconnectSocket() {
  clearInterval(heartbeat);
  clearTimeout(reconnectTimer);
  if (socket) {
    socket.onclose = null;
    socket.onmessage = null;
    try { socket.close(); } catch {}
    socket = null;
  }
  state.connected = false;
}

function wsSend(payload) {
  if (socket?.readyState === 1) socket.send(JSON.stringify(payload));
}

/* ------------------------------ socket events ----------------------------- */

async function handleSocket(data) {
  switch (data.type) {
    case 'hello':
      state.online = new Set(data.online || []);
      break;

    case 'message:new': {
      const { message, chat } = data;
      if (!message) return;
      const chatCtx = chat || state.chats.find((c) => c.id === message.chatId);
      if (message.enc === 'e2ee.secret.v1') {
        await secretDecrypt(chatCtx, message);
        if (chat?.lastMessage?.enc === 'e2ee.secret.v1') await secretDecrypt(chatCtx, chat.lastMessage);
      } else if (message.enc) {
        await E2EE.decryptMessage(chatCtx, message);
        if (chat?.lastMessage?.enc) await E2EE.decryptMessage(chatCtx, chat.lastMessage);
      }
      if (message.reply) {
        const target = (state.messages.get(message.chatId) || []).find((m) => m.id === message.reply.id);
        if (target?.text) message.reply.text = target.text;
      }
      upsertMessage(message.chatId, message);
      if (chat) upsertChat(chat);
      const isActive = message.chatId === state.activeChatId;
      if (isActive) {
        const host = $('#messages');
        const near = isNearBottom(host, 260) || message.senderId === state.me?.id;
        if (message.senderId !== state.me?.id) state.typing.delete(message.chatId);
        renderMessages(message.chatId);
        if (near) scrollToBottom(host);
        markReadActive();
        updateChatHeaderStatus();
      }
      if (state.tab === 'chats') renderChats();
      updateBadges();
      if (!isActive && message.senderId !== state.me?.id) haptic(6);
      break;
    }

    case 'message:edit':
      if (data.message) {
        const chatCtx = state.chats.find((c) => c.id === data.message.chatId);
        if (data.message.enc === 'e2ee.secret.v1') await secretDecrypt(chatCtx, data.message);
        else if (data.message.enc) await E2EE.decryptMessage(chatCtx, data.message);
        upsertMessage(data.message.chatId, data.message);
        if (data.message.chatId === state.activeChatId) renderMessages(data.message.chatId);
        if (state.tab === 'chats') renderChats();
      }
      break;

    case 'message:delete':
      state.messages.get(data.chatId)?.forEach((m) => {
        if (m.id === data.messageId) m.deletedAt = Date.now();
      });
      if (data.chatId === state.activeChatId) renderMessages(data.chatId);
      loadChats();
      break;

    case 'reaction':
      state.messages.get(data.chatId)?.forEach((m) => {
        if (m.id === data.messageId) m.reactions = data.reactions;
      });
      if (data.chatId === state.activeChatId) renderMessages(data.chatId);
      break;

    case 'typing': {
      if (data.userId === state.me?.id) return;
      if (data.on) {
        const user = state.chats.flatMap((c) => c.other ? [c.other] : []).find((u) => u.id === data.userId);
        state.typing.set(data.chatId, { userId: data.userId, name: user?.displayName || '', until: Date.now() + 3500 });
        setTimeout(() => {
          const t = state.typing.get(data.chatId);
          if (t && t.until <= Date.now()) {
            state.typing.delete(data.chatId);
            if (data.chatId === state.activeChatId) updateChatHeaderStatus();
            if (data.chatId === state.activeChatId) renderMessages(data.chatId);
          }
        }, 3600);
        if (data.chatId === state.activeChatId) { updateChatHeaderStatus(); renderMessages(data.chatId); }
      } else {
        state.typing.delete(data.chatId);
        if (data.chatId === state.activeChatId) { updateChatHeaderStatus(); renderMessages(data.chatId); }
      }
      if (state.tab === 'chats') renderChats();
      break;
    }

    case 'read': {
      const chat = state.chats.find((c) => c.id === data.chatId);
      if (chat && data.userId !== state.me?.id) {
        chat.peerReadId = Math.max(chat.peerReadId || 0, data.messageId);
        if (data.chatId === state.activeChatId) renderMessages(data.chatId);
      }
      break;
    }

    case 'presence': {
      if (data.online) state.online.add(data.userId);
      else state.online.delete(data.userId);
      state.chats.forEach((c) => { if (c.other?.id === data.userId) c.other.lastSeen = data.lastSeen; });
      if (state.tab === 'chats') renderChats();
      if (state.tab === 'people') loadPeople();
      if (activeChat()) updateChatHeaderStatus();
      break;
    }

    case 'chat:new':
      if (data.chat) {
        upsertChat(data.chat);
        if (state.tab === 'chats') renderChats();
        updateBadges();
      }
      break;

    case 'secret:request':
      if (data.chat) { upsertChat(data.chat); if (state.tab === 'chats') renderChats(); toast('Запрос на секретный чат'); }
      break;
    case 'secret:approved':
      if (data.chat) { upsertChat(data.chat); if (data.chat.id === state.activeChatId) renderMessages(data.chat.id); if (state.tab === 'chats') renderChats(); }
      break;
    case 'secret:rejected':
      if (data.chatId) { loadChats(); if (state.tab === 'chats') renderChats(); }
      break;

    case 'user:updated':
      state.chats.forEach((c) => { if (c.other?.id === data.user.id) c.other = { ...c.other, ...data.user }; });
      if (data.user.id === state.me?.id) setMe(data.user);
      if (state.tab === 'chats') renderChats();
      break;

    case 'call:incoming': callManager.incoming(data.call, data.from); break;
    case 'call:ringing': callManager.onRinging(data.call); break;
    case 'call:accepted': callManager.onAccepted(data.call); break;
    case 'call:signal': callManager.onSignal(data.data); break;
    case 'call:unavailable': callManager.onUnavailable(); break;
    case 'call:busy': callManager.onBusy(); break;
    case 'call:finished': callManager.onFinished(data); if (state.tab === 'calls') renderCalls(); break;
  }
}

/* --------------------------------- helpers -------------------------------- */

function sameDay(a, b) { return new Date(a).toDateString() === new Date(b).toDateString(); }

function sendTyping(on) {
  if (!state.activeChatId) return;
  const nowTs = Date.now();
  if (on) {
    if (nowTs - typingSentAt > 2000) { wsSend({ type: 'typing', chatId: state.activeChatId, on: true }); typingSentAt = nowTs; }
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => { sendTyping(false); }, 2600);
  } else {
    if (nowTs - typingSentAt < 2600 && typingSentAt) wsSend({ type: 'typing', chatId: state.activeChatId, on: false });
    typingSentAt = 0;
    clearTimeout(typingTimer);
  }
}

function markReadActive() {
  if (!state.activeChatId || document.hidden) return;
  const list = state.messages.get(state.activeChatId) || [];
  const last = [...list].reverse().find((m) => m.id > 0);
  if (!last) return;
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  if (chat && chat.unread > 0) {
    chat.unread = 0;
    updateBadges();
  }
  wsSend({ type: 'read', chatId: state.activeChatId, messageId: last.id });
  api.post(`/api/chats/${state.activeChatId}/read`, { messageId: last.id }).catch(() => {});
}
