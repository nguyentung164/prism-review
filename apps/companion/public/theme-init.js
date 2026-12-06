(function () {
  try {
    var saved = localStorage.getItem('prism-companion-theme');
    var theme = saved === 'light' || saved === 'dark' ? saved : 'dark';
    var isDark = theme === 'dark';
    var html = document.documentElement;
    html.classList.toggle('dark', isDark);
    html.classList.toggle('light', !isDark);
    html.dataset.theme = theme;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', isDark ? '#08090d' : '#f1f3f8');
    }
    var internals = window.__TAURI_INTERNALS__;
    if (internals && typeof internals.invoke === 'function') {
      internals.invoke('sync_ios_appearance', { isDark: isDark }).catch(function () {});
    }
  } catch (e) {
    // ignore
  }
})();
