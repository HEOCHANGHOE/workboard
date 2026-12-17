// Runs in the small sign-in window that the Ovis panel opens (auth-popup.html).
// Google sends the window back here with the session in the address; this hands it to the
// panel that opened the window (same origin only), removes it from the address and closes.
(function () {
  'use strict';
  const params = new URLSearchParams(window.location.search);
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const message = {
    type: 'wb-auth',
    access_token: hash.get('access_token') || '',
    refresh_token: hash.get('refresh_token') || '',
    code: params.get('code') || '',
    error: hash.get('error_description') || params.get('error_description') || ''
  };
  let delivered = false;
  try {
    if (window.opener) {
      window.opener.postMessage(message, window.location.origin);
      delivered = true;
    }
  } catch (error) {
    delivered = false;
  }
  window.history.replaceState(null, '', window.location.pathname);
  const text = document.getElementById('authPopupText');
  if (text) {
    text.textContent = message.error
      ? `로그인하지 못했습니다: ${message.error}`
      : delivered
        ? '로그인했습니다. 이 창은 곧 닫힙니다.'
        : '로그인 창을 연 화면을 찾지 못했습니다. 이 창을 닫고 Work Board에서 다시 로그인하세요.';
  }
  if (delivered && !message.error) window.setTimeout(() => window.close(), 500);
})();
