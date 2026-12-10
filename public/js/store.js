export const state = {
  me: null,
  chats: [],
  messages: new Map(),     // chatId -> Message[]
  hasMore: new Set(),
  activeChatId: null,
  online: new Set(),
  typing: new Map(),       // chatId -> { userId, name, until }
  users: [],
  calls: [],
  replyTo: null,
  editing: null,
  tab: 'chats',
  recording: null,
  connected: false,
};

export const bus = new EventTarget();
export const emit = (name, detail) => bus.dispatchEvent(new CustomEvent(name, { detail }));
export const on = (name, fn) => bus.addEventListener(name, (e) => fn(e.detail));

export function setMe(user) {
  state.me = user;
  localStorage.setItem('volna.me', JSON.stringify(user));
}

export function loadCachedMe() {
  try { return JSON.parse(localStorage.getItem('volna.me') || 'null'); } catch { return null; }
}

export function activeChat() {
  return state.chats.find((c) => c.id === state.activeChatId) || null;
}

export function upsertChat(chat) {
  const i = state.chats.findIndex((c) => c.id === chat.id);
  if (i === -1) state.chats.push(chat);
  else state.chats[i] = { ...state.chats[i], ...chat };
  state.chats.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
}

export function upsertMessage(chatId, message) {
  const list = state.messages.get(chatId) || [];
  const i = list.findIndex((m) => m.id === message.id);
  if (i === -1) list.push(message);
  else list[i] = { ...list[i], ...message };
  list.sort((a, b) => a.id - b.id);
  state.messages.set(chatId, list);
}

export function totalUnread() {
  return state.chats.reduce((n, c) => n + (c.unread || 0), 0);
}
