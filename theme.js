// Screen theme: 시스템 / 라이트 / 다크, plus compact density.
// The choice is kept in wb_tweaks_v22 (synced like other settings). "시스템" follows the
// computer's setting, which is what the Ovis app does too. ?theme=dark|light in the address
// forces a theme for that page only (useful for the Ovis panel). Replaces edit-mode.js.
(function () {
  'use strict';

  const KEY = 'wb_tweaks_v22';
  const ORDER = ['system', 'light', 'dark'];
  const LABELS = { system: '시스템', light: '라이트', dark: '다크' };
  const ICONS = {
    system:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 2a6 6 0 0 1 0 12z" fill="currentColor"/></svg>',
    light:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="currentColor"/><g stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1"/></g></svg>',
    dark: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 9.6A5.8 5.8 0 0 1 6.4 2.5a5.8 5.8 0 1 0 7.1 7.1z" fill="currentColor"/></svg>'
  };
  const root = document.documentElement;
  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function readSettings() {
    try {
      const parsed = JSON.parse(localStorage.getItem(KEY) || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      return {};
    }
  }

  // Older versions stored only dark: true/false from the hidden tweaks panel.
  function preference(settings = readSettings()) {
    if (ORDER.includes(settings.theme)) return settings.theme;
    return settings.dark === true ? 'dark' : 'system';
  }

  function forcedTheme() {
    try {
      const value = new URLSearchParams(window.location.search).get('theme');
      return value === 'dark' || value === 'light' ? value : '';
    } catch (error) {
      return '';
    }
  }

  function resolve(pref) {
    if (pref === 'light' || pref === 'dark') return pref;
    return media && media.matches ? 'dark' : 'light';
  }

  function apply() {
    const settings = readSettings();
    const pref = preference(settings);
    const theme = forcedTheme() || resolve(pref);
    root.dataset.theme = theme;
    root.dataset.themePref = pref;
    root.style.colorScheme = theme;
    document.body?.classList.toggle('density-compact', settings.compact === true);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#131316' : '#f2efe9');
    const button = document.getElementById('themeBtn');
    if (button) {
      button.innerHTML = `${ICONS[pref]}<span class="theme-btn-label">${LABELS[pref]}</span>`;
      button.title = `화면 테마: ${LABELS[pref]} (누르면 바뀝니다)`;
      button.setAttribute('aria-label', `화면 테마: ${LABELS[pref]}`);
    }
    return theme;
  }

  function setPreference(pref) {
    if (!ORDER.includes(pref)) return;
    const settings = readSettings();
    settings.theme = pref;
    delete settings.dark;
    localStorage.setItem(KEY, JSON.stringify(settings));
    apply();
  }

  function cycle() {
    const pref = preference();
    setPreference(ORDER[(ORDER.indexOf(pref) + 1) % ORDER.length]);
  }

  apply();
  if (media) {
    const onChange = () => apply();
    if (media.addEventListener) media.addEventListener('change', onChange);
    else if (media.addListener) media.addListener(onChange);
  }
  // Another tab, or a cloud pull, may change the setting.
  window.addEventListener('storage', (event) => {
    if (event.key === KEY) apply();
  });
  window.addEventListener('focus', apply);

  function bind() {
    const button = document.getElementById('themeBtn');
    if (button && !button.dataset.bound) {
      button.dataset.bound = '1';
      button.addEventListener('click', cycle);
    }
    apply();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  window.WorkBoardTheme = { apply, cycle, setPreference, preference: () => preference() };
})();
