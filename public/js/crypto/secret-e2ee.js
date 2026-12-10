/* Secret chat keyring: master password + PBKDF2-SHA256(210k) + AES-GCM
   Private ECDH P-256 key stays client-side; encrypted at rest; server gets only public key + keyId. */

const enc = new TextEncoder();
const dec = new TextDecoder();

const PBKDF2_ITERATIONS = 210000;
const KDF_HASH = 'SHA-256';
const KDF_SALT_LEN = 16;
const GCM_IV_LEN = 12;
const CURVE = { name: 'ECDH', namedCurve: 'P-256' };
const EC_ALGO = { kty: 'EC', crv: 'P-256' };

let memory = null; // { userId, privateKey, publicKey, keyId, keyPublicKeyJwk }

function b64(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function unb64(s) {
  const t = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const pad = t.length % 4 ? '='.repeat(4 - (t.length % 4)) : '';
  return Uint8Array.from(atob(t + pad), (c) => c.charCodeAt(0));
}
function randomBytes(n) { return crypto.getRandomValues(new Uint8Array(n)); }

function storeKey(userId) { return `volna.secret.keyring.${userId || 'anon'}`; }

function readStored(userId) {
  try { return JSON.parse(localStorage.getItem(storeKey(userId)) || 'null'); } catch { return null; }
}
function writeStored(userId, record) { localStorage.setItem(storeKey(userId), JSON.stringify(record)); }

function publicJwk(pub) { return { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y }; }

export async function keyIdFromPublic(publicKey) {
  const canonical = JSON.stringify({ kty: 'EC', crv: 'P-256', x: publicKey.x, y: publicKey.y });
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(canonical));
  return b64(digest).slice(0, 16);
}

async function deriveKek(masterPassword, salt, iterations = PBKDF2_ITERATIONS) {
  const base = await crypto.subtle.importKey('raw', enc.encode(masterPassword), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: KDF_HASH },
    base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export function status(userId = memory?.userId || null) {
  return {
    userId,
    unlocked: !!memory,
    keyId: memory?.keyId || null,
    publicKey: memory?.publicKey || null,
    created: readStored(userId)?.createdAt || null,
    hasKeyring: !!readStored(userId || null),
  };
}
export const isUnlocked = () => !!memory;
export const keyId = () => memory?.keyId || null;
export const publicKey = () => memory?.publicKey || null;

export async function unlock(userId, masterPassword) {
  if (!userId) throw new Error('Нет пользователя');
  if (!masterPassword || String(masterPassword).length < 4) throw new Error('Мастер-пароль слишком короткий (минимум 4 символа)');
  const saved = readStored(userId);
  let privJwk = null;
  let pub = null;
  let kid = null;
  let createdAt = nowSafe();

  if (saved?.ciphertext) {
    // decrypt private key
    const kek = await deriveKek(String(masterPassword), unb64(saved.salt), saved.iterations || PBKDF2_ITERATIONS);
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(saved.iv) }, kek, unb64(saved.ciphertext));
    } catch {
      throw new Error('Неверный мастер-пароль');
    }
    privJwk = JSON.parse(dec.decode(plain));
    pub = saved.publicKey;
    kid = saved.keyId;
    createdAt = saved.createdAt || createdAt;
  } else {
    // create new keypair + wrap
    const pair = await crypto.subtle.generateKey(CURVE, true, ['deriveKey']);
    privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const pubJwkRaw = await crypto.subtle.exportKey('jwk', pair.publicKey);
    pub = publicJwk(pubJwkRaw);
    kid = await keyIdFromPublic(pub);
    const salt = randomBytes(KDF_SALT_LEN);
    const iv = randomBytes(GCM_IV_LEN);
    const kek = await deriveKek(String(masterPassword), salt, PBKDF2_ITERATIONS);
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, kek, enc.encode(JSON.stringify(privJwk)));
    writeStored(userId, {
      version: 1, kdf: 'PBKDF2', hash: KDF_HASH, iterations: PBKDF2_ITERATIONS,
      salt: b64(salt), iv: b64(iv), ciphertext: b64(ciphertext),
      publicKey: pub, keyId: kid, createdAt,
    });
  }

  const privateKey = await crypto.subtle.importKey('jwk', privJwk, CURVE, false, ['deriveKey']);
  memory = { userId, privateKey, publicKey: pub, keyId: kid, publicKeyJwk: pub };
  return status(userId);
}

export function lock() { memory = null; }

export async function changeMasterPassword(userId, oldPassword, newPassword) {
  await unlock(userId, oldPassword); // verifies + loads priv in memory but at-rest key stays old
  // re-wrap existing private key under new password
  // We need private key JWK again: decrypt stored with old, re-wrap with new
  const saved = readStored(userId);
  const oldKek = await deriveKek(String(oldPassword), unb64(saved.salt), saved.iterations || PBKDF2_ITERATIONS);
  const privPlain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(saved.iv) }, oldKek, unb64(saved.ciphertext));
  const privJwk = JSON.parse(dec.decode(privPlain));
  const salt = randomBytes(KDF_SALT_LEN);
  const iv = randomBytes(GCM_IV_LEN);
  const newKek = await deriveKek(String(newPassword), salt, PBKDF2_ITERATIONS);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, newKek, enc.encode(JSON.stringify(privJwk)));
  writeStored(userId, { ...saved, salt: b64(salt), iv: b64(iv), ciphertext: b64(ciphertext), iterations: PBKDF2_ITERATIONS });
  return true;
}

function nowSafe() { return Date.now(); }

async function sharedSecret(peerPublicJwk) {
  if (!memory?.privateKey) throw new Error('Keyring не разблокирован');
  const peer = await crypto.subtle.importKey('jwk', peerPublicJwk, CURVE, false, []);
  return crypto.subtle.deriveKey(
    { name: 'ECDH', public: peer }, memory.privateKey,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

/* Отправитель шифрует, получатель расшифрует: ECDH(sender.priv, receiver.pub) == ECDH(receiver.priv, sender.pub) */
export async function encryptSecret(peerPublicKey, text) {
  if (!memory?.privateKey || !memory?.publicKey) throw new Error('Keyring не разблокирован');
  if (!peerPublicKey?.x || !peerPublicKey?.y) throw new Error('Ключ собеседника недоступен');
  const key = await sharedSecret(peerPublicKey);
  const iv = randomBytes(GCM_IV_LEN);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(text));
  return `v1.${b64(iv)}.${b64(data)}`;
}

export async function decryptSecret(peerPublicKey, payload) {
  if (!memory?.privateKey) throw new Error('Keyring не разблокирован');
  const parts = String(payload || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('bad payload');
  const key = await sharedSecret(peerPublicKey);
  const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(parts[1]) }, key, unb64(parts[2]));
  return dec.decode(data);
}

/* Строки безопасности для ручной сверки ключей. Симметричные по обоим концам. */
export async function safetyNumber(ownPublicKey, peerPublicKey) {
  const a = enc.encode(JSON.stringify(publicJwk(ownPublicKey)));
  const b = enc.encode(JSON.stringify(publicJwk(peerPublicKey)));
  const ordered = [a, b].sort((x, y) => {
    const la = x.length, lb = y.length, n = Math.min(la, lb);
    for (let i = 0; i < n; i++) { if (x[i] !== y[i]) return x[i] - y[i]; }
    return la - lb;
  });
  const concat = new Uint8Array(ordered[0].length + ordered[1].length);
  concat.set(ordered[0], 0); concat.set(ordered[1], ordered[0].length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', concat));
  let n = 0n;
  for (let i = 0; i < digest.length; i++) n = (n << 8n) + BigInt(digest[i]);
  const MOD = 10n ** 60n;
  const numStr = (n % MOD).toString(10).padStart(60, '0');
  const groups = [];
  for (let i = 0; i < numStr.length; i += 5) groups.push(numStr.slice(i, i + 5));
  return groups.join(' ');
}

export { EC_ALGO, PBKDF2_ITERATIONS };
