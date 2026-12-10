/* Landing interactions: QR popup + copy + APK check + reduced-motion. */
const APK_URL = new URL('/downloads/volna.apk', location.origin).href;
const APK_PUBLIC_URL = new URL('/downloads/volna.apk', location.origin).href;

document.getElementById('downloadApk')?.setAttribute('href', APK_PUBLIC_URL);
document.getElementById('qrLink')?.setAttribute('href', APK_URL);

const popup = document.getElementById('qrPopup');
const qrImage = document.getElementById('qrImage');
let returnFocus = null;

function openQr() {
  returnFocus = document.activeElement;
  const qrSrc = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=10&data=${encodeURIComponent(APK_URL)}`;
  if (qrImage) qrImage.src = qrSrc;
  if (popup) popup.hidden = false;
  document.getElementById('qrClose')?.focus();
}
function closeQr() {
  if (popup) popup.hidden = true;
  returnFocus?.focus?.();
}

document.getElementById('qrOpen')?.addEventListener('click', openQr);
document.getElementById('qrClose')?.addEventListener('click', closeQr);
popup?.addEventListener('click', (e) => { if (e.target === popup) closeQr(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && popup && !popup.hidden) closeQr(); });

/* Copy link helper for share buttons, if added. */
document.querySelectorAll('[data-copy-link]').forEach((b) => {
  b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(location.href); } catch {} });
});

/* APK availability check. */
(async () => {
  const btn = document.getElementById('downloadApk');
  if (!btn) return;
  try { const r = await fetch(APK_PUBLIC_URL, { method: 'HEAD' }); if (!r.ok) throw new Error('missing'); }
  catch { /* file will still be shown; deployment may serve it after upload */ }
})();
