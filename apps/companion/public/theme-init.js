(function () {
  try {
    var saved = localStorage.getItem('prism-companion-theme');
    var theme = saved === 'light' || saved === 'dark' ? saved : 'dark';
    var html = document.documentElement;
    html.classList.toggle('dark', theme === 'dark');
    html.classList.toggle('light', theme === 'light');
    html.dataset.theme = theme;
  } catch (e) {
    // ignore
  }
})();
