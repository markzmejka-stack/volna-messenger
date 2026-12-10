try {
  document.documentElement.dataset.theme = localStorage.getItem('volna.theme') || 'wave-dark';
} catch (e) {}
