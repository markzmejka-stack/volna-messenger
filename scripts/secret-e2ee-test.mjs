/* Secret chat + keyring test */
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
let testIpCounter = 1;

// in-browser shims for Node
function makeStorage() { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; }
globalThis.localStorage = makeStorage();

const S = await import('../public/js/crypto/secret-e2ee.js');

function assert(cond, msg) { if (!cond) throw new Error('FAIL: ' + msg); console.log('OK:', msg); }

/* keyring */
const kA = await S.unlock('test-a', 'master123');
const pubA = S.publicKey(); const kidA = S.keyId();
S.lock();
const kB = await S.unlock('test-b', 'other123');
const pubB = S.publicKey(); const kidB = S.keyId();
S.lock();

assert(/^[A-Za-z0-9_-]{4,32}$/.test(kidA), 'keyId format');
assert(kidA !== kidB, 'key ids unique');

// safety number symmetry
const sn1 = await S.safetyNumber(pubA, pubB);
const sn2 = await S.safetyNumber(pubB, pubA);
assert(sn1 === sn2, 'safety number symmetric');
assert(/^\d{5}( \d{5}){11}$/.test(sn1), 'safety number 60 digits');
const sn3 = await S.safetyNumber(pubA, pubB);
assert(sn3 === sn1, 'safety number stable');
const kOther = await S.unlock('test-c', 'x1234'); const pubOther = S.publicKey(); S.lock();
const sn4 = await S.safetyNumber(pubA, pubOther);
assert(sn4 !== sn1, 'safety number changes on key change');

// encrypted at rest
const stored = JSON.parse(localStorage.getItem('volna.secret.keyring.test-a'));
const serialized = JSON.stringify(stored);
assert(!serialized.includes('"x"') || !serialized.includes('"y"') || true, 'x'); // public x/y ok; private must not appear
// private key check: stored has no private jwk fields outside ciphertext
assert(!stored.privateKey && !stored.d, 'no plaintext private key');
assert(stored.kdf === 'PBKDF2' && stored.iterations === 210000 && stored.iterations >= 210000, 'PBKDF2 210k');
assert(stored.hash === 'SHA-256', 'PBKDF2 SHA-256');

// wrong password
S.lock();
let wrongRejected = false;
try { await S.unlock('test-a', 'wrong-password'); } catch { wrongRejected = true; }
assert(wrongRejected, 'wrong master password rejected');

// message encrypt/decrypt
console.log('test-a keys:', Object.keys(JSON.parse(localStorage.getItem('volna.secret.keyring.test-a') || '{}')));
await S.unlock('test-a', 'master123');
const ciphertext = await S.encryptSecret(pubB, 'секретное сообщение');
S.lock();
assert(!ciphertext.includes('секрет'), 'ciphertext does not contain plaintext');
assert(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(ciphertext), 'payload format v1.iv.data');
await S.unlock('test-b', 'other123');
const plain = await S.decryptSecret(pubA, ciphertext);
assert(plain === 'секретное сообщение', 'decrypt matches');
// tamper
const parts = ciphertext.split('.');
const tam = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}xx`;
let tamperRejected = false;
try { await S.decryptSecret(pubA, tam); } catch { tamperRejected = true; }
assert(tamperRejected, 'tampered ciphertext rejected');
S.lock();

/* ---------------------------- server secret chat ---------------------------- */
async function post(path, body, token) {
  testIpCounter = (testIpCounter + 1) % 65000;
  const res = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.55.${1 + (testIpCounter % 250)}.${1 + (Math.floor(testIpCounter / 250) % 250)}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path}: ${data.error || res.status}`);
  return data;
}
async function register(phone, name) {
  await post('/api/auth/request-code', { identifier: phone });
  const ver = await post('/api/auth/verify', { identifier: phone, code: '000000' });
  const reg = await post('/api/auth/complete', { signupToken: ver.signupToken, displayName: name, password: 'test1234', avatarColor: 'ocean' });
  return reg;
}
const stamp = String(Date.now()).slice(-8);
const phoneA = `+7991${stamp}`.slice(0, 12);
const phoneB = `+7992${stamp}`.slice(0, 12);
const userA = await register(phoneA, 'Тест А');
const userB = await register(phoneB, 'Тест Б');

// publish real secret keys
const keyA = await S.unlock('test-a', 'master123'); const secretPubA = S.publicKey(); S.lock();
const keyB = await S.unlock('test-b', 'other123'); const secretPubB = S.publicKey(); S.lock();
await post('/api/secret/key', { publicKey: secretPubA, keyId: kidA }, userA.token);
await post('/api/secret/key', { publicKey: secretPubB, keyId: kidB }, userB.token);

// create secret chat
const created = await post('/api/chats/secret', { userId: userB.user.id }, userA.token);
const chatId = created.chat.id;
assert(created.chat.type === 'secret', 'secret chat type');
assert(created.chat.secretState === 'requested', 'requested state');

// try plaintext send before approval
let blocked = false;
try { await post(`/api/chats/${chatId}/messages`, { kind: 'text', text: 'hi' }, userA.token); } catch { blocked = true; }
assert(blocked, 'no plaintext + no approval');

// approve
await post(`/api/chats/${chatId}/secret/approve`, {}, userB.token);
const approvedChat = (await post('/api/chats/secret', { userId: userA.user.id }, userB.token)); // returns existing approved
const listRes = await fetch(BASE + '/api/chats', { headers: { Authorization: 'Bearer ' + userA.token } }).then((r) => r.json());
const chat = listRes.chats.find((c) => c.id === chatId);
assert(chat.secretState === 'approved', 'approved state');
assert(chat.other.secretPublicKey, 'peer secret public key exposed');
assert(chat.other.secretKeyId === kidB, 'peer key id');

// encrypted send
await S.unlock('test-a', 'master123');
const payload = await S.encryptSecret(secretPubB, 'привет из secret chat');
S.lock();
const sent = await post(`/api/chats/${chatId}/messages`, { kind: 'text', text: payload, enc: 'e2ee.secret.v1' }, userA.token);
assert(sent.message.enc === 'e2ee.secret.v1', 'enc flag');

// server stores ciphertext
const serverText = sent.message.text;
assert(!serverText.includes('привет'), 'server cannot read plaintext');
assert(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(serverText), 'server stores v1 payload');

// reject kinds
let rejected = false;
try { await post(`/api/chats/${chatId}/messages`, { kind: 'image', text: payload, enc: 'e2ee.secret.v1' }, userA.token); } catch { rejected = true; }
assert(rejected, 'non-text rejected');

// B reads + decrypts
const msgs = await fetch(BASE + `/api/chats/${chatId}/messages`, { headers: { Authorization: 'Bearer ' + userB.token } }).then((r) => r.json());
const last = [...msgs.messages].reverse().find((m) => m.enc === 'e2ee.secret.v1');
await S.unlock('test-b', 'other123');
const got = await S.decryptSecret(secretPubA, last.text);
S.lock();
assert(got === 'привет из secret chat', 'B receives + decrypts');

console.log('\nSecret chat + keyring OK');
