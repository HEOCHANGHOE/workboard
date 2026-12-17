// Agent inbox: items a coding agent (Claude Code / Codex in Ovis) sent with the `wb` command.
// New tasks and meetings are applied right away (with undo). Changes to existing data wait
// on the home screen until the user presses "반영". Everything goes through WorkBoardApp,
// so task history keeps working. Items are treated as untrusted input and validated here again.
(function () {
  'use strict';

  const POLL_MS = 20000;
  const STALE_CLAIM_MS = 2 * 60 * 1000;
  const KINDS = ['create_task', 'update_task', 'complete_task', 'delete_task', 'add_note', 'create_meeting'];
  const CHANNELS = ['웍스', '메일', '전화', '회의', '구두', '기타'];
  const STATUSES = ['미진행', '진행중', '대기', '완료'];
  const NOTE_STATES = ['정상', '주의', '지연', '보류'];
  const NOTE_FIELDS = { progress: '진행', next: '다음', issue: '이슈', memo: '메모' };
  const CHANGE_LABELS = {
    name: '업무명',
    project: '프로젝트',
    dueDate: '마감일',
    dueTime: '마감 시각',
    channel: '채널',
    status: '상태',
    impact: '영향도',
    urgency: '긴급도',
    linkage: '연결도',
    description: '상세',
    outcome: '성과'
  };
  const LEVELS = { 1: '낮음', 2: '보통', 3: '높음' };

  const $ = (id) => document.getElementById(id);
  const escapeHtml = (value) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  let pending = [];
  let lastApplied = null; // { taskIds: [], meetingIds: [], at }
  let unavailable = false;
  let polling = false;
  let timer = null;

  // ---------- validation ----------
  const str = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  const isDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  const isClock = (value) => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  const level = (value) => ([1, 2, 3].includes(Number(value)) ? Number(value) : undefined);

  function toKoreanTime(hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    return `${h >= 12 ? '오후' : '오전'} ${String(h % 12 || 12).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  // Returns only known, well-formed task fields. Unknown or malformed values are dropped.
  function cleanTaskFields(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    if (str(raw.name, 200)) out.name = str(raw.name, 200);
    if (typeof raw.project === 'string') out.project = str(raw.project, 80);
    if (isDate(raw.dueDate)) out.dueDate = raw.dueDate;
    if (raw.dueDate === '') out.dueDate = '';
    if (isClock(raw.dueTime)) out.dueTime = toKoreanTime(raw.dueTime);
    if (CHANNELS.includes(raw.channel)) out.channel = raw.channel;
    if (STATUSES.includes(raw.status)) out.status = raw.status;
    ['impact', 'urgency', 'linkage'].forEach((field) => {
      if (level(raw[field])) out[field] = level(raw[field]);
    });
    if (typeof raw.description === 'string') out.description = str(raw.description, 4000);
    if (typeof raw.outcome === 'string') out.outcome = str(raw.outcome, 2000);
    return out;
  }

  // Turns a stored inbox row into something the app can apply, or null when it is malformed.
  function parseItem(row) {
    if (!row || !KINDS.includes(row.kind) || !row.payload || typeof row.payload !== 'object') return null;
    const p = row.payload;
    const base = {
      id: String(row.id),
      kind: row.kind,
      source: str(row.source, 60),
      createdAt: row.created_at,
      claimedAt: row.claimed_at
    };
    if (row.kind === 'create_task') {
      const task = cleanTaskFields(p);
      if (!task.name) return null;
      if (task.dueDate && !task.dueTime) task.dueTime = '';
      return { ...base, task };
    }
    if (row.kind === 'update_task') {
      const changes = cleanTaskFields(p.changes);
      if (!str(p.taskId, 120) || !Object.keys(changes).length) return null;
      return { ...base, taskId: str(p.taskId, 120), changes, reason: str(p.reason, 300) };
    }
    if (row.kind === 'complete_task' || row.kind === 'delete_task') {
      if (!str(p.taskId, 120)) return null;
      return {
        ...base,
        taskId: str(p.taskId, 120),
        outcome: str(p.outcome, 2000),
        reason: str(p.reason, 300)
      };
    }
    if (row.kind === 'add_note') {
      const note = {};
      Object.keys(NOTE_FIELDS).forEach((field) => {
        if (str(p[field], 1000)) note[field] = str(p[field], 1000);
      });
      if (NOTE_STATES.includes(p.status)) note.status = p.status;
      if (!str(p.project, 80) || !Object.keys(note).length) return null;
      return { ...base, project: str(p.project, 80), note };
    }
    if (!str(p.title, 200)) return null;
    return { ...base, meeting: p };
  }

  // ---------- cloud ----------
  function cloud() {
    const handle = window.WorkBoardCloud;
    return handle?.isReady?.() ? handle.getClient() : null;
  }

  function isMissingFunction(error) {
    return (
      Boolean(error) &&
      (error.code === 'PGRST202' ||
        error.code === '42883' ||
        /Could not find the function/i.test(error.message || ''))
    );
  }

  async function resolve(id, status, note) {
    const client = cloud();
    if (!client) return false;
    const { data, error } = await client.rpc('work_board_resolve_agent_item', {
      p_id: id,
      p_status: status,
      p_note: note || null
    });
    if (error) {
      console.error('Agent inbox resolve failed:', error);
      return false;
    }
    return data === true;
  }

  // ---------- applying ----------
  function app() {
    return window.WorkBoardApp;
  }

  function findTask(id) {
    return (app()?.getTasks?.() || []).find((task) => task.id === id) || null;
  }

  async function applyCreates(items) {
    const tasks = items.filter((item) => item.kind === 'create_task');
    const meetings = items.filter((item) => item.kind === 'create_meeting');
    const createdIds = [];
    const meetingIds = [];
    const updates = [];
    if (tasks.length && app()) {
      // addTasks drops nothing here: every item already has a name.
      const created = app().addTasks(tasks.map((item) => item.task));
      created.forEach((task, index) => {
        createdIds.push(task.id);
        updates.push(resolve(tasks[index].id, 'applied', `task:${task.id}`));
      });
    }
    for (const item of meetings) {
      const meeting = window.WorkBoardMeetings?.addMeeting?.(item.meeting);
      if (meeting) {
        meetingIds.push(meeting.id);
        (meeting.actionItems || []).forEach((action) => action.taskId && createdIds.push(action.taskId));
        updates.push(resolve(item.id, 'applied', `meeting:${meeting.id}`));
      } else {
        updates.push(resolve(item.id, 'dismissed', '회의록을 저장하지 못함'));
      }
    }
    await Promise.all(updates);
    if (createdIds.length || meetingIds.length) {
      lastApplied = {
        taskIds: createdIds,
        meetingIds,
        taskCount: tasks.length,
        meetingCount: meetingIds.length,
        at: Date.now()
      };
    }
  }

  // Applies one suggestion after the user pressed 반영. Returns a short result message.
  async function applySuggestion(item) {
    const a = app();
    if (!a) return '앱이 아직 준비되지 않았습니다.';
    const needsTask = ['update_task', 'complete_task', 'delete_task'].includes(item.kind);
    const task = needsTask ? findTask(item.taskId) : null;
    if (needsTask && !task) {
      await resolve(item.id, 'dismissed', '업무를 찾을 수 없음');
      return '대상 업무를 찾을 수 없어 무시했습니다.';
    }
    const claimed = await resolve(item.id, 'applied');
    if (!claimed) return '다른 기기에서 이미 처리한 제안입니다.';
    if (item.kind === 'create_task') {
      const created = a.addTasks([item.task]);
      return created.length ? '업무를 등록했습니다.' : '등록하지 못했습니다.';
    }
    if (item.kind === 'create_meeting') {
      return window.WorkBoardMeetings?.addMeeting?.(item.meeting)
        ? '회의록을 저장했습니다.'
        : '회의록을 저장하지 못했습니다.';
    }
    if (item.kind === 'update_task') {
      a.patchTask(task.id, item.changes);
      return '업무를 수정했습니다.';
    }
    if (item.kind === 'complete_task') {
      a.patchTask(task.id, { status: '완료', ...(item.outcome ? { outcome: item.outcome } : {}) });
      return '완료로 바꿨습니다.';
    }
    if (item.kind === 'delete_task') {
      a.removeTasks([task.id]);
      return '업무를 삭제했습니다.';
    }
    a.appendProjectNote(item.project, item.note);
    return '운영노트에 추가했습니다.';
  }

  // ---------- polling ----------
  async function poll() {
    const client = cloud();
    if (!client || unavailable || polling) return 0;
    polling = true;
    try {
      const claimed = await client.rpc('work_board_claim_agent_items');
      if (claimed.error) {
        if (isMissingFunction(claimed.error)) unavailable = true;
        else console.error('Agent inbox claim failed:', claimed.error);
        return 0;
      }
      const rows = Array.isArray(claimed.data) ? claimed.data : [];
      const parsed = [];
      for (const row of rows) {
        const item = parseItem(row);
        if (item) parsed.push(item);
        else await resolve(String(row?.id), 'dismissed', '형식이 올바르지 않음');
      }
      await applyCreates(
        parsed.filter((item) => item.kind === 'create_task' || item.kind === 'create_meeting')
      );
      await loadPending(client);
      render();
      return rows.length;
    } catch (error) {
      console.error('Agent inbox poll failed:', error);
      return 0;
    } finally {
      polling = false;
    }
  }

  async function loadPending(client) {
    const { data, error } = await client
      .from('work_board_agent_inbox')
      .select('id, kind, payload, status, source, created_at, claimed_at')
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(100);
    if (error) {
      if (isMissingFunction(error) || error.code === '42P01') unavailable = true;
      return;
    }
    const now = Date.now();
    pending = (data || [])
      .map(parseItem)
      .filter(Boolean)
      // A create that was just claimed is being applied by some device; show it only if that device stalled.
      .filter(
        (item) =>
          !['create_task', 'create_meeting'].includes(item.kind) ||
          now - new Date(item.claimedAt || 0).getTime() > STALE_CLAIM_MS
      );
  }

  // ---------- rendering ----------
  function levelText(value) {
    return LEVELS[value] || value;
  }

  function describe(item) {
    if (item.kind === 'create_task')
      return {
        kind: '새 업무',
        title: item.task.name,
        detail: [item.task.project, item.task.dueDate].filter(Boolean).join(' · ')
      };
    if (item.kind === 'create_meeting')
      return { kind: '회의록', title: str(item.meeting.title, 200), detail: str(item.meeting.date, 10) };
    if (item.kind === 'add_note') {
      const parts = Object.entries(item.note).map(([field, value]) =>
        field === 'status' ? `상태 ${value}` : `${NOTE_FIELDS[field]}: ${value}`
      );
      return { kind: '운영노트', title: item.project, detail: parts.join(' / ') };
    }
    const task = findTask(item.taskId);
    const title = task ? task.name : `없는 업무 (${item.taskId})`;
    if (item.kind === 'complete_task')
      return {
        kind: '완료 처리',
        title,
        detail: [item.outcome && `성과: ${item.outcome}`, item.reason].filter(Boolean).join(' · ')
      };
    if (item.kind === 'delete_task')
      return { kind: '삭제', title, detail: item.reason ? `이유: ${item.reason}` : '' };
    const parts = Object.entries(item.changes).map(([field, value]) => {
      const before = task ? task[field] : '';
      const show = (v) => (['impact', 'urgency', 'linkage'].includes(field) ? levelText(v) : v || '없음');
      if (field === 'description' || field === 'outcome') return `${CHANGE_LABELS[field]} 변경`;
      return `${CHANGE_LABELS[field]} ${show(before)} › ${show(value)}`;
    });
    if (item.reason) parts.push(`이유: ${item.reason}`);
    return { kind: '업무 수정', title, detail: parts.join(', ') };
  }

  function render() {
    const card = $('agentInboxCard');
    if (!card) return;
    const rows = [];
    if (lastApplied && Date.now() - lastApplied.at < 10 * 60 * 1000) {
      const bits = [];
      if (lastApplied.taskCount) bits.push(`업무 ${lastApplied.taskCount}건`);
      if (lastApplied.meetingCount) bits.push(`회의록 ${lastApplied.meetingCount}건`);
      const extra = lastApplied.taskIds.length - lastApplied.taskCount;
      if (extra > 0) bits.push(`액션아이템 업무 ${extra}건`);
      rows.push(`
        <div class="cap-group-head agent-applied">
          <span>Claude가 ${escapeHtml(bits.join(', '))}을 등록했습니다</span>
          <span class="agent-head-actions">
            <button type="button" class="text-link" data-agent-action="show">보기</button>
            <button type="button" class="text-link" data-agent-action="undo">되돌리기</button>
            <button type="button" class="text-link muted" data-agent-action="clear" aria-label="알림 닫기">닫기</button>
          </span>
        </div>`);
    }
    if (pending.length) {
      rows.push(`
        <div class="cap-group-head">
          <span>확인이 필요한 제안 ${pending.length}건</span>
          ${pending.length > 1 ? '<button type="button" class="btn btn-primary cap-small-btn" data-agent-action="accept-all">모두 반영</button>' : ''}
        </div>`);
      pending.forEach((item) => {
        const text = describe(item);
        rows.push(`
          <div class="cap-row cap-proposal">
            <span class="cap-kind">${escapeHtml(text.kind)}</span>
            <span class="cap-name cap-name-static">${escapeHtml(text.title)}</span>
            <span class="cap-meta cap-detail">${escapeHtml(text.detail)}</span>
            <button type="button" class="btn btn-primary cap-small-btn" data-agent-action="accept" data-id="${escapeHtml(item.id)}">반영</button>
            <button type="button" class="text-link" data-agent-action="dismiss" data-id="${escapeHtml(item.id)}">무시</button>
          </div>`);
      });
    }
    card.hidden = rows.length === 0;
    $('agentInboxBody').innerHTML = rows.join('');
  }

  function setStatus(message) {
    const el = $('agentInboxStatus');
    if (el) el.textContent = message || '';
  }

  async function onClick(event) {
    const button = event.target.closest('[data-agent-action]');
    if (!button) return;
    const action = button.dataset.agentAction;
    if (action === 'clear') {
      lastApplied = null;
      render();
      return;
    }
    if (action === 'show') {
      app()?.setTab?.('tasks');
      return;
    }
    if (action === 'undo' && lastApplied) {
      app()?.removeTasks?.(lastApplied.taskIds);
      lastApplied.meetingIds.forEach((id) => window.WorkBoardMeetings?.removeMeeting?.(id));
      lastApplied = null;
      setStatus('Claude가 등록한 항목을 되돌렸습니다.');
      render();
      return;
    }
    const targets =
      action === 'accept-all' ? pending.slice() : pending.filter((item) => item.id === button.dataset.id);
    if (!targets.length) return;
    button.disabled = true;
    const messages = [];
    for (const item of targets) {
      if (action === 'dismiss') {
        await resolve(item.id, 'dismissed');
        messages.push('무시했습니다.');
      } else {
        messages.push(await applySuggestion(item));
      }
      pending = pending.filter((p) => p.id !== item.id);
    }
    setStatus(targets.length > 1 ? `${targets.length}건을 처리했습니다.` : messages[0]);
    render();
  }

  let started = false;
  function start() {
    if (started) return;
    started = true;
    $('agentInboxCard')?.addEventListener('click', onClick);
    window.clearInterval(timer);
    timer = window.setInterval(() => {
      if (!document.hidden) poll();
    }, POLL_MS);
    window.addEventListener('focus', () => poll());
    window.setTimeout(poll, 1500);
  }

  window.WorkBoardAgentInbox = {
    poll,
    pending: () => pending.slice(),
    lastApplied: () => (lastApplied ? { ...lastApplied } : null),
    isAvailable: () => !unavailable,
    _reset: () => {
      pending = [];
      lastApplied = null;
      unavailable = false;
      polling = false;
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
