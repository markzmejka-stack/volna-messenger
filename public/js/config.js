// Конфигурация клиента. В браузере работаем на том же origin, в APK — на сохранённый адрес сервера.
const NATIVE = !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());

const saved = localStorage.getItem('volna.server') || '';

export const CONFIG = {
  native: NATIVE,
  server: (saved || (NATIVE ? '' : location.origin)).replace(/\/+$/, ''),
};

export function setServer(url) {
  const value = String(url || '').trim().replace(/\/+$/, '');
  if (!value) return;
  localStorage.setItem('volna.server', value);
  CONFIG.server = value;
}

export function clearServer() {
  localStorage.removeItem('volna.server');
  CONFIG.server = NATIVE ? '' : location.origin;
}

export function apiUrl(path) {
  return `${CONFIG.server}${path}`;
}

export function wsUrl(token) {
  const base = CONFIG.server || location.origin;
  return base.replace(/^http/, 'ws') + `/ws?token=${encodeURIComponent(token)}`;
}
