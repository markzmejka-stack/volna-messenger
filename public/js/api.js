import { CONFIG, apiUrl } from './config.js';

let token = localStorage.getItem('volna.token') || '';

export function getToken() { return token; }
export function setToken(value) {
  token = value || '';
  if (token) localStorage.setItem('volna.token', token);
  else localStorage.removeItem('volna.token');
}

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function request(path, { method = 'GET', body, form, signal } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body && !form) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(apiUrl(path), {
      method,
      headers,
      body: form ? form : body ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (e) {
    throw new ApiError('Нет соединения с сервером', 0);
  }

  let data = null;
  const type = res.headers.get('content-type') || '';
  if (type.includes('application/json')) {
    try { data = await res.json(); } catch { data = null; }
  }
  if (!res.ok) {
    if (res.status === 401 && token) {
      setToken('');
      window.dispatchEvent(new CustomEvent('volna:unauthorized'));
    }
    throw new ApiError(data?.error || `Ошибка ${res.status}`, res.status);
  }
  return data;
}

export const api = {
  get: (path, opts) => request(path, opts),
  post: (path, body, opts) => request(path, { ...opts, method: 'POST', body }),
  patch: (path, body, opts) => request(path, { ...opts, method: 'PATCH', body }),
  del: (path, opts) => request(path, { ...opts, method: 'DELETE' }),
  upload: (file) => {
    const form = new FormData();
    form.append('file', file);
    return request('/api/upload', { method: 'POST', form });
  },
};

export function serverReachable() {
  return request('/api/health').then(() => true).catch(() => false);
}
