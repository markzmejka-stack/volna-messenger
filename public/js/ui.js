export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export const icon = (name, cls = '') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

export function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return [...parts[0]].slice(0, 2).join('').toUpperCase();
  return ([...parts[0]][0] + [...parts[1]][0]).toUpperCase();
}

export function avatar(user, { size = '', online = false, presence = false } = {}) {
  const color = user?.avatarColor || user?.avatar_color || 'aurora';
  const name = user?.displayName || user?.display_name || user?.title || '?';
  const iconText = user?.avatarIcon || user?.avatar_icon || null;
  const dot = presence && online ? '<i class="presence-dot"></i>' : '';
  return `<div class="avatar-wrap"><div class="avatar ${size} c-${esc(color)}"><span>${esc(iconText || initials(name))}</span>${dot}</div></div>`;
}

export function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();

export function fmtDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 864e5);
  if (sameDay(d, today)) return 'Сегодня';
  if (sameDay(d, yesterday)) return 'Вчера';
  const opts = { day: 'numeric', month: 'long' };
  if (d.getFullYear() !== today.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('ru-RU', opts);
}

export function fmtLast(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (sameDay(d, new Date())) return fmtTime(ts);
  if (sameDay(d, new Date(Date.now() - 864e5))) return 'вчера';
  if (Date.now() - ts < 6 * 864e5) return d.toLocaleDateString('ru-RU', { weekday: 'short' });
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

export function fmtDuration(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
}

export function fmtSeen(ts, online) {
  if (online) return 'в сети';
  if (!ts) return 'не в сети';
  const diff = Date.now() - ts;
  if (diff < 60e3) return 'был(а) только что';
  if (diff < 36e5) return `был(а) ${Math.floor(diff / 60e3)} мин назад`;
  if (diff < 864e5) return `был(а) ${Math.floor(diff / 36e5)} ч назад`;
  return `был(а) ${new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })}`;
}

export function linkify(text) {
  const safe = esc(text);
  return safe.replace(/(https?:\/\/[^\s<]+)/g, (url) => {
    const clean = url.replace(/[.,;:!?)]+$/, '');
    const tail = url.slice(clean.length);
    return `<a href="${clean}" target="_blank" rel="noopener noreferrer">${clean}</a>${tail}`;
  });
}

export function toast(message, type = '') {
  const host = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 260); }, 2600);
}

export function haptic(ms = 8) {
  try { navigator.vibrate?.(ms); } catch {}
}

/* ------------------------------- bottom sheet ------------------------------ */

let sheetTimer = null;

export function openSheet(html, { onMount, dismissable = true } = {}) {
  clearTimeout(sheetTimer);
  const wrap = $('#sheetWrap');
  const sheet = $('#sheet');
  sheet.innerHTML = `<div class="sheet-grip"></div>${html}`;
  sheet.style.animation = 'sheetUp .34s cubic-bezier(.22,1,.36,1)';
  wrap.hidden = false;
  $('#sheetBackdrop').onclick = dismissable ? closeSheet : null;
  onMount?.(sheet);
  return sheet;
}

export function closeSheet() {
  const wrap = $('#sheetWrap');
  if (wrap.hidden) return;
  const sheet = $('#sheet');
  sheet.style.animation = 'sheetUp .2s ease reverse';
  clearTimeout(sheetTimer);
  sheetTimer = setTimeout(() => {
    wrap.hidden = true;
    sheet.style.animation = '';
    sheet.innerHTML = '';
  }, 190);
}

export function confirmSheet({ title, text, ok = 'Подтвердить', danger = false }) {
  return new Promise((resolve) => {
    openSheet(`
      <div class="sheet-title">${esc(title)}</div>
      ${text ? `<p style="padding:4px 14px 16px;color:var(--muted);font-size:13.5px;line-height:1.55">${esc(text)}</p>` : ''}
      <button class="sheet-item ${danger ? 'danger' : ''}" data-ok>${icon(danger ? 'trash' : 'check')}<span>${esc(ok)}</span></button>
      <button class="sheet-item" data-cancel>${icon('close')}<span>Отмена</span></button>
    `, {
      onMount(sheet) {
        sheet.querySelector('[data-ok]').onclick = () => { closeSheet(); resolve(true); };
        sheet.querySelector('[data-cancel]').onclick = () => { closeSheet(); resolve(false); };
      },
    });
  });
}

export function promptSheet({ title, label, value = '', ok = 'Сохранить', multiline = false }) {
  return new Promise((resolve) => {
    openSheet(`
      <div class="sheet-title">${esc(title)}</div>
      <div class="field" style="padding: 2px 12px 12px">
        ${label ? `<label>${esc(label)}</label>` : ''}
        ${multiline
          ? `<textarea data-input rows="3">${esc(value)}</textarea>`
          : `<input data-input value="${esc(value)}" />`}
      </div>
      <button class="sheet-item" data-ok>${icon('check')}<span>${esc(ok)}</span></button>
      <button class="sheet-item" data-cancel>${icon('close')}<span>Отмена</span></button>
    `, {
      onMount(sheet) {
        const input = sheet.querySelector('[data-input]');
        setTimeout(() => { input.focus(); input.select?.(); }, 120);
        sheet.querySelector('[data-ok]').onclick = () => { const v = input.value.trim(); closeSheet(); resolve(v); };
        sheet.querySelector('[data-cancel]').onclick = () => { closeSheet(); resolve(null); };
      },
    });
  });
}

export function debounce(fn, ms = 300) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export function scrollToBottom(host, smooth = true) {
  requestAnimationFrame(() => {
    host.scrollTo({ top: host.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  });
}

export function isNearBottom(host, px = 160) {
  return host.scrollHeight - host.scrollTop - host.clientHeight < px;
}
