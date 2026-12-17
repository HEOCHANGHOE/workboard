// 관리 > Ovis 연결: connection keys for the `wb` command (Claude Code / Codex in Ovis).
// A key is made here in the browser. Only its SHA-256 hash is sent to Supabase; the key
// itself is shown once so the user can paste it into `wb login` on their computer.
(function () {
  'use strict';

  const INSTALL_COMMAND =
    'curl -fsSL https://raw.githubusercontent.com/HEOCHANGHOE/workboard/main/tools/ovis/install.sh | sh';
  const $ = (id) => document.getElementById(id);
  const escapeHtml = (value) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  let keys = [];
  let armedRevoke = '';

  function client() {
    const handle = window.WorkBoardCloud;
    return handle?.isReady?.() ? handle.getClient() : null;
  }

  function isMissing(error) {
    return (
      Boolean(error) &&
      (error.code === 'PGRST202' ||
        error.code === '42P01' ||
        error.code === '42883' ||
        /Could not find/i.test(error.message || ''))
    );
  }

  function toBase64Url(bytes) {
    let text = '';
    bytes.forEach((b) => {
      text += String.fromCharCode(b);
    });
    return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function sha256Hex(text) {
    const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function newKey() {
    const bytes = new Uint8Array(32);
    window.crypto.getRandomValues(bytes);
    return toBase64Url(bytes);
  }

  function setNotice(message, tone = '') {
    const el = $('ovisNotice');
    if (!el) return;
    el.textContent = message;
    el.dataset.tone = tone;
    el.hidden = !message;
  }

  function formatTime(value) {
    if (!value) return '사용 기록 없음';
    const d = new Date(value);
    return Number.isNaN(d.getTime())
      ? '-'
      : d.toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function renderKeys() {
    const box = $('ovisKeyList');
    if (!box) return;
    if (!keys.length) {
      box.innerHTML = '<div class="ovis-empty">아직 만든 연결 키가 없습니다.</div>';
      return;
    }
    box.innerHTML = keys
      .map(
        (key) => `
        <div class="ovis-key-row">
          <div class="ovis-key-main">
            <span class="ovis-key-label">${escapeHtml(key.label || '이름 없는 키')}</span>
            <span class="ovis-key-meta">만든 날 ${escapeHtml(formatTime(key.created_at))} · 마지막 사용 ${escapeHtml(formatTime(key.last_used_at))}</span>
          </div>
          <button type="button" class="btn ${armedRevoke === key.token_hash ? 'btn-danger' : 'btn-secondary'} cap-small-btn" data-ovis-revoke="${escapeHtml(key.token_hash)}">
            ${armedRevoke === key.token_hash ? '정말 끊기' : '끊기'}
          </button>
        </div>`
      )
      .join('');
  }

  async function loadKeys() {
    const c = client();
    if (!c) return;
    const { data, error } = await c
      .from('work_board_agent_tokens')
      .select('token_hash, label, created_at, last_used_at, revoked_at')
      .is('revoked_at', null)
      .order('created_at', { ascending: false });
    if (error) {
      if (isMissing(error))
        setNotice(
          'Supabase에 연결용 SQL이 아직 없습니다. supabase-schema.sql을 SQL Editor에서 다시 실행하세요 (OVIS.md 1단계).',
          'warn'
        );
      else setNotice('연결 키 목록을 불러오지 못했습니다.', 'error');
      return;
    }
    keys = Array.isArray(data) ? data : [];
    renderKeys();
  }

  async function createKey() {
    const c = client();
    if (!c) return;
    const button = $('ovisCreateKey');
    button.disabled = true;
    try {
      const key = newKey();
      const hash = await sha256Hex(key);
      const label = ($('ovisKeyLabel').value || '').trim().slice(0, 60) || 'Ovis';
      const { error } = await c.rpc('work_board_create_agent_token', { p_token_hash: hash, p_label: label });
      if (error) {
        if (isMissing(error))
          setNotice(
            'Supabase에 연결용 SQL이 아직 없습니다. supabase-schema.sql을 SQL Editor에서 다시 실행하세요 (OVIS.md 1단계).',
            'warn'
          );
        else if (error.code === '54000')
          setNotice('연결 키는 10개까지 만들 수 있습니다. 안 쓰는 키를 먼저 끊으세요.', 'warn');
        else setNotice(`연결 키를 만들지 못했습니다: ${error.message || ''}`, 'error');
        return;
      }
      $('ovisNewKey').value = key;
      $('ovisNewKeyBox').hidden = false;
      setNotice('');
      await loadKeys();
    } finally {
      button.disabled = false;
    }
  }

  async function revokeKey(hash) {
    if (armedRevoke !== hash) {
      armedRevoke = hash;
      renderKeys();
      return;
    }
    armedRevoke = '';
    const c = client();
    if (!c) return;
    const { error } = await c.rpc('work_board_revoke_agent_token', { p_token_hash: hash });
    if (error) setNotice('연결을 끊지 못했습니다.', 'error');
    else setNotice('연결을 끊었습니다. 그 키로는 더 이상 읽거나 보낼 수 없습니다.', 'ok');
    await loadKeys();
  }

  async function copy(text, button) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand('copy');
      } catch {
        /* nothing else to try */
      }
      area.remove();
    }
    if (button) {
      const original = button.textContent;
      button.textContent = '복사됨';
      setTimeout(() => {
        button.textContent = original;
      }, 1500);
    }
  }

  function open() {
    $('syncMenu')?.setAttribute('hidden', '');
    $('ovisModal').classList.add('open');
    $('ovisNewKeyBox').hidden = true;
    $('ovisNewKey').value = '';
    $('ovisInstallCommand').textContent = INSTALL_COMMAND;
    armedRevoke = '';
    const ready = Boolean(client());
    $('ovisKeySection').hidden = !ready;
    setNotice(
      ready ? '' : 'Google로 로그인하고 승인된 계정에서만 연결 키를 만들 수 있습니다.',
      ready ? '' : 'warn'
    );
    if (ready) loadKeys();
  }

  function close() {
    $('ovisModal').classList.remove('open');
    // The key is shown once; do not leave it in the page.
    $('ovisNewKey').value = '';
    $('ovisNewKeyBox').hidden = true;
  }

  let started = false;
  function init() {
    if (started || !$('ovisModal')) return;
    started = true;
    $('ovisConnectBtn')?.addEventListener('click', open);
    $('ovisClose').addEventListener('click', close);
    $('ovisDone').addEventListener('click', close);
    $('ovisModal').addEventListener('click', (event) => {
      if (event.target.id === 'ovisModal') close();
      const revoke = event.target.closest('[data-ovis-revoke]');
      if (revoke) revokeKey(revoke.dataset.ovisRevoke);
      const copyBtn = event.target.closest('[data-ovis-copy]');
      if (copyBtn) {
        const source = $(copyBtn.dataset.ovisCopy);
        copy(source.value ?? source.textContent, copyBtn);
      }
    });
    $('ovisCreateKey').addEventListener('click', createKey);
  }

  window.WorkBoardOvis = { open, close, sha256Hex };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
