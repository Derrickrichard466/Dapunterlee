(() => {
  const STORAGE_KEY = 'dapunterlee-theme';
  const ORDER = ['system', 'light', 'dark'];
  const LABELS = { system: 'System', light: 'Light', dark: 'Dark' };
  const media = window.matchMedia('(prefers-color-scheme: dark)');

  function readMode() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (ORDER.includes(saved)) return saved;
    } catch {}
    return 'system';
  }

  function resolve(mode) {
    if (mode === 'system') return media.matches ? 'dark' : 'light';
    return mode;
  }

  let mode = readMode();

  function syncUI() {
    const button = document.getElementById('btn-theme');
    const label = document.getElementById('theme-label');
    if (!button) return;
    const next = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
    button.title = `Theme: ${LABELS[mode]} (click for ${LABELS[next]})`;
    button.setAttribute('aria-label', `Theme: ${LABELS[mode]}. Switch to ${LABELS[next]}.`);
    if (label) label.textContent = LABELS[mode];
  }

  function apply() {
    const root = document.documentElement;
    root.dataset.themeMode = mode;
    root.dataset.theme = resolve(mode);
    syncUI();
  }

  function setMode(next) {
    mode = ORDER.includes(next) ? next : 'system';
    try {
      localStorage.setItem(STORAGE_KEY, mode);
    } catch {}
    apply();
  }

  function cycle() {
    setMode(ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length]);
  }

  media.addEventListener('change', () => {
    if (mode === 'system') apply();
  });

  apply();

  window.DapTheme = {
    get mode() {
      return mode;
    },
    set: setMode,
    cycle,
    syncUI,
  };
})();
