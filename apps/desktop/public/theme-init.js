(function () {
  try {
    var saved = localStorage.getItem('prism-theme');
    var theme = saved === 'light' ? 'light' : 'dark';
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.documentElement.classList.toggle('light', theme === 'light');
    document.documentElement.dataset.theme = theme;
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      document.documentElement.classList.add('tauri-frameless');
    }
  } catch (_e) {
    // ignore storage errors
  }
})();
