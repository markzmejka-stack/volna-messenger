/* Small enhancements: APK availability + copy link + reduced motion. */
(async () => {
  const apkBtn = document.getElementById('downloadApk');
  const apkBtn2 = document.querySelectorAll('a[download="Volna.apk"]');
  const note = document.getElementById('heroNote');
  const apkUrl = new URL('assets/app-debug.apk', location.href).href;

  // Verify APK exists; show clear message if it doesn't.
  try {
    const res = await fetch(apkUrl, { method: 'HEAD' });
    if (!res.ok) throw new Error('missing');
  } catch {
    if (note) note.textContent = 'APK пока не загружен рядом с сайтом. Перейдите в веб-версию или добавьте app-debug.apk.';
    apkBtn?.setAttribute('aria-disabled', 'true');
    apkBtn2.forEach((a) => a.setAttribute('aria-disabled', 'true'));
  }

  // Share current landing URL.
  const share = document.createElement('button');
  share.className = 'btn btn-ghost';
  share.type = 'button';
  share.textContent = 'Копировать ссылку';
  share.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(location.href); share.textContent = 'Скопировано'; }
    catch { share.textContent = location.href; }
    setTimeout(() => { share.textContent = 'Копировать ссылку'; }, 1800);
  });
  const actions = document.querySelector('.hero-actions');
  if (actions) actions.appendChild(share);
})();
