// Agent inbox: items a coding agent (Claude Code / Codex in Ovis) sent with the `wb` command.
// New tasks and meetings are applied right away (with undo). Changes to existing data wait
// on the home screen until the user presses "반영". Everything goes through WorkBoardApp,
// so task history keeps working. Items are treated as untrusted input and validated here again.
//
// Order for every item: take it on the server (applying) -> change local data -> record applied.
// If the change fails, the item goes back to pending and stays on screen. If only the final
// record fails, this device remembers it (wb_agent_ledger_v1) and sends it again, and the item
// is never applied twice: tasks and meetings carry the inbox item id (agentItemId).
// Everything held here belongs to one signed-in account and is dropped when the account changes.
(function () {
  'use strict';

  const POLL_MS = 20000;
  const LEASE_MS = 5 * 60 * 1000; // same as work_board_begin_agent_item in supabase-schema.sql
  const LEDGER_KEY = 'wb_agent_ledger_v1';
  const LEDGER_MS = 14 * 24 * 60 * 60 * 1000;
  const COMM_ERROR = '서버와 통신하지 못해 처리하지 못했습니다. 잠시 뒤 다시 누르세요.';
  const KINDS = ['create_task', 'update_task', 'complete_task', 'delete_task', 'add_note', 'create_meeting'];
  const CREATE_KINDS = ['create_task', 'create_meeting'];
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
  let account = null; // user id that everything above belongs to
  let generation = 0; // changes with the account; answers to older requests are dropped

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
      status: String(row.status || ''),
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

  // ---------- account ----------
  function currentUser() {
    const handle = window.WorkBoardCloud;
    if (!handle?.isReady?.()) return null;
    return handle.getUserId?.() || null;
  }

  function client() {
    return currentUser() ? window.WorkBoardCloud.getClient() : null;
  }

  // Drops everything held for the previous account when the signed-in account changes.
  function syncAccount() {
    const user = currentUser();
    if (user !== account) {
      account = user;
      generation += 1;
      pending = [];
      lastApplied = null;
      unavailable = false;
      polling = false;
      render();
    }
    return user;
  }

  // True when an answer belongs to an earlier account or session and must be thrown away.
  const outdated = (gen, user) => gen !== generation || currentUser() !== user;

  // ---------- ledger: final records this device still has to send ----------
  function readLedger() {
    try {
      const parsed = JSON.parse(localStorage.getItem(LEDGER_KEY) || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function ledgerFor(user) {
    const mine = readLedger()[user];
    return mine && typeof mine === 'object' && !Array.isArray(mine) ? mine : {};
  }

  function writeLedger(user, entries) {
    const all = readLedger();
    const cutoff = Date.now() - LEDGER_MS;
    const kept = {};
    Object.entries(entries).forEach(([id, entry]) => {
      if (entry && Number(entry.at) > cutoff) kept[id] = entry;
    });
    if (Object.keys(kept).length) all[user] = kept;
    else delete all[user];
    try {
      localStorage.setItem(LEDGER_KEY, JSON.stringify(all));
    } catch (error) {
      console.warn('Agent inbox ledger not saved:', error);
    }
  }

  function remember(user, id, status, note) {
    const entries = ledgerFor(user);
    entries[id] = { status, note: note || '', at: Date.now() };
    writeLedger(user, entries);
  }

  function forget(user, id) {
    const entries = ledgerFor(user);
    if (!entries[id]) return;
    delete entries[id];
    writeLedger(user, entries);
  }

  // ---------- server calls: each returns 'ok', 'gone' (another device has it) or 'error' ----------
  function isMissingFunction(error) {
    return (
      Boolean(error) &&
      (error.code === 'PGRST202' ||
        error.code === '42883' ||
        /Could not find the function/i.test(error.message || ''))
    );
  }

  async function call(c, name, args) {
    try {
      const { data, error } = await c.rpc(name, args);
      if (error) {
        console.warn(`Agent inbox ${name} failed:`, error);
        return 'error';
      }
      return data === true ? 'ok' : 'gone';
    } catch (error) {
      console.warn(`Agent inbox ${name} failed:`, error);
      return 'error';
    }
  }

  const begin = (c, id) => call(c, 'work_board_begin_agent_item', { p_id: id });
  const resolve = (c, id, status, note) =>
    call(c, 'work_board_resolve_agent_item', { p_id: id, p_status: status, p_note: note || null });

  // Records the final status of an item this device already acted on; keeps it for later if that fails.
  async function settle(c, user, id, status, note) {
    const result = await resolve(c, id, status, note);
    if (result === 'error') remember(user, id, status, note);
    else forget(user, id);
    return result;
  }

  async function flushLedger(c, user, gen) {
    for (const [id, entry] of Object.entries(ledgerFor(user))) {
      if (outdated(gen, user)) return;
      const result = await resolve(c, id, entry.status, entry.note);
      if (result !== 'error') forget(user, id);
    }
  }

  // ---------- applying ----------
  function app() {
    return window.WorkBoardApp;
  }

  function findTask(id) {
    return (app()?.getTasks?.() || []).find((task) => task.id === id) || null;
  }

  // The task or meeting an inbox item already made, here or on another device (synced data).
  function madeBy(item) {
    if (item.kind === 'create_task') {
      const task = (app()?.getTasks?.() || []).find((t) => t.agentItemId === item.id);
      return task ? `task:${task.id}` : '';
    }
    if (item.kind === 'create_meeting') {
      const meeting = window.WorkBoardMeetings?.findByAgentItem?.(item.id);
      return meeting ? `meeting:${meeting.id}` : '';
    }
    return '';
  }

  // Makes the meeting for one item. The item id is set last so the payload cannot choose it.
  function addMeetingFor(item) {
    const meeting = window.WorkBoardMeetings?.addMeeting?.({ ...item.meeting, agentItemId: item.id });
    if (!meeting) throw new Error('회의록을 저장하지 못했습니다.');
    return meeting;
  }

  // New tasks and meetings that this device just took with claim (status applying).
  async function applyCreates(c, user, gen, items) {
    if (!items.length || outdated(gen, user)) return;
    const a = app();
    if (!a) return; // they stay applying and come back after the lease
    const records = [];
    const createdTaskIds = [];
    const meetingIds = [];
    let taskCount = 0;

    const taskItems = items.filter((item) => item.kind === 'create_task');
    const fresh = taskItems.filter((item) => !madeBy(item));
    let created = [];
    try {
      created = fresh.length ? a.addTasks(fresh.map((item) => ({ ...item.task, agentItemId: item.id }))) : [];
    } catch (error) {
      console.warn('Agent inbox: tasks not added:', error);
    }
    const byItem = new Map(created.map((task) => [task.agentItemId, task]));
    taskItems.forEach((item) => {
      const made = byItem.get(item.id);
      if (made) {
        createdTaskIds.push(made.id);
        taskCount += 1;
        records.push(settle(c, user, item.id, 'applied', `task:${made.id}`));
        return;
      }
      const existing = madeBy(item);
      if (existing) records.push(settle(c, user, item.id, 'applied', existing));
      else records.push(resolve(c, item.id, 'pending', '바로 등록하지 못해 제안으로 남김'));
    });

    items
      .filter((item) => item.kind === 'create_meeting')
      .forEach((item) => {
        const existing = madeBy(item);
        if (existing) {
          records.push(settle(c, user, item.id, 'applied', existing));
          return;
        }
        try {
          const meeting = addMeetingFor(item);
          meetingIds.push(meeting.id);
          (meeting.actionItems || []).forEach(
            (action) => action.taskId && createdTaskIds.push(action.taskId)
          );
          records.push(settle(c, user, item.id, 'applied', `meeting:${meeting.id}`));
        } catch (error) {
          records.push(resolve(c, item.id, 'pending', '바로 저장하지 못해 제안으로 남김'));
        }
      });

    await Promise.all(records);
    if (outdated(gen, user)) return;
    if (createdTaskIds.length || meetingIds.length) {
      lastApplied = {
        taskIds: createdTaskIds,
        meetingIds,
        taskCount,
        meetingCount: meetingIds.length,
        at: Date.now()
      };
    }
  }

  // Changes local data for one item. Throws with a short Korean message when it cannot.
  function change(item) {
    const a = app();
    if (CREATE_KINDS.includes(item.kind)) {
      const existing = madeBy(item);
      if (existing) return { note: existing, message: '이미 등록된 항목입니다.' };
      if (item.kind === 'create_task') {
        const created = a.addTasks([{ ...item.task, agentItemId: item.id }]);
        if (!created.length) throw new Error('업무를 등록하지 못했습니다.');
        return { note: `task:${created[0].id}`, message: '업무를 등록했습니다.' };
      }
      const meeting = addMeetingFor(item);
      return { note: `meeting:${meeting.id}`, message: '회의록을 저장했습니다.' };
    }
    if (item.kind === 'add_note') {
      if (!a.appendProjectNote(item.project, item.note)) throw new Error('운영노트에 추가하지 못했습니다.');
      return { note: '', message: '운영노트에 추가했습니다.' };
    }
    const task = findTask(item.taskId);
    if (!task) throw new Error('대상 업무를 찾을 수 없습니다.');
    if (item.kind === 'update_task') {
      if (!a.patchTask(task.id, item.changes)) throw new Error('업무를 수정하지 못했습니다.');
      return { note: '', message: '업무를 수정했습니다.' };
    }
    if (item.kind === 'complete_task') {
      const patch = { status: '완료', ...(item.outcome ? { outcome: item.outcome } : {}) };
      if (!a.patchTask(task.id, patch)) throw new Error('완료로 바꾸지 못했습니다.');
      return { note: '', message: '완료로 바꿨습니다.' };
    }
    if (!a.removeTasks([task.id])) throw new Error('업무를 삭제하지 못했습니다.');
    return { note: '', message: '업무를 삭제했습니다.' };
  }

  // Applies one item after the user pressed 반영. Returns { result: 'ok'|'gone'|'error', message }.
  async function applyOne(item) {
    const user = currentUser();
    const c = client();
    if (!user || !c || user !== account)
      return { result: 'error', message: '로그인 상태가 바뀌어 처리하지 않았습니다.' };
    if (!app()) return { result: 'error', message: '앱이 아직 준비되지 않았습니다.' };
    const needsTask = ['update_task', 'complete_task', 'delete_task'].includes(item.kind);
    if (needsTask && !findTask(item.taskId)) {
      const result = await resolve(c, item.id, 'dismissed', '업무를 찾을 수 없음');
      if (result === 'error') return { result, message: COMM_ERROR };
      return { result: 'ok', message: '대상 업무를 찾을 수 없어 무시했습니다.' };
    }
    const taken = await begin(c, item.id);
    if (taken === 'error') return { result: 'error', message: COMM_ERROR };
    if (taken === 'gone')
      return { result: 'gone', message: '다른 기기에서 이미 처리했거나 처리 중인 제안입니다.' };
    if (currentUser() !== user)
      return { result: 'error', message: '로그인 상태가 바뀌어 처리하지 않았습니다.' };
    let done;
    try {
      done = change(item);
    } catch (error) {
      const reason = error?.message || '알 수 없는 오류';
      const released = await resolve(c, item.id, 'pending', `적용 실패: ${reason}`);
      return {
        result: 'error',
        message: `적용하지 못했습니다: ${reason}${released === 'error' ? ' (5분 뒤 다시 누를 수 있습니다)' : ''}`
      };
    }
    const recorded = await settle(c, user, item.id, 'applied', done.note);
    return {
      result: 'ok',
      message: recorded === 'error' ? `${done.message} 서버 기록은 연결되면 다시 보냅니다.` : done.message
    };
  }

  async function dismissOne(item) {
    const user = currentUser();
    const c = client();
    if (!user || !c || user !== account)
      return { result: 'error', message: '로그인 상태가 바뀌어 처리하지 않았습니다.' };
    const result = await resolve(c, item.id, 'dismissed');
    if (result === 'error') return { result, message: COMM_ERROR };
    if (result === 'gone') return { result, message: '다른 기기에서 이미 처리한 제안입니다.' };
    return { result, message: '무시했습니다.' };
  }

  function summarize(outcomes) {
    if (outcomes.length === 1) return outcomes[0].message;
    const count = (result) => outcomes.filter((o) => o.result === result).length;
    const parts = [`처리 ${count('ok')}건`];
    if (count('gone')) parts.push(`다른 기기에서 처리됨 ${count('gone')}건`);
    if (count('error')) parts.push(`실패 ${count('error')}건(목록에 남김)`);
    return parts.join(', ');
  }

  // ---------- polling ----------
  async function poll() {
    const user = syncAccount();
    const c = client();
    if (!user || !c || unavailable || polling) return 0;
    const gen = generation;
    polling = true;
    try {
      await flushLedger(c, user, gen);
      if (outdated(gen, user)) return 0;
      const claimed = await c.rpc('work_board_claim_agent_items');
      // Items claimed for an account that is gone stay applying/pending on the server and come back later.
      if (outdated(gen, user)) return 0;
      if (claimed.error) {
        if (isMissingFunction(claimed.error)) unavailable = true;
        else console.warn('Agent inbox claim failed:', claimed.error);
        return 0;
      }
      const rows = Array.isArray(claimed.data) ? claimed.data : [];
      const parsed = [];
      for (const row of rows) {
        const item = parseItem(row);
        if (item) parsed.push(item);
        else await resolve(c, String(row?.id), 'dismissed', '형식이 올바르지 않음');
      }
      if (outdated(gen, user)) return 0;
      await applyCreates(
        c,
        user,
        gen,
        parsed.filter((item) => CREATE_KINDS.includes(item.kind))
      );
      if (outdated(gen, user)) return 0;
      await loadPending(c, user, gen);
      if (outdated(gen, user)) return 0;
      render();
      return rows.length;
    } catch (error) {
      console.warn('Agent inbox poll failed:', error);
      return 0;
    } finally {
      if (gen === generation) polling = false;
    }
  }

  async function loadPending(c, user, gen) {
    const { data, error } = await c
      .from('work_board_agent_inbox')
      .select('id, kind, payload, status, source, created_at, claimed_at')
      .in('status', ['pending', 'applying'])
      .order('created_at', { ascending: true })
      .limit(100);
    if (outdated(gen, user)) return;
    if (error) {
      if (isMissingFunction(error) || error.code === '42P01') unavailable = true;
      return;
    }
    const now = Date.now();
    const ledger = ledgerFor(user);
    const next = [];
    (data || []).map(parseItem).forEach((item) => {
      if (!item || ledger[item.id]) return; // done here; only the server record is still being sent
      // Another device is applying it right now. Shown again if that device stops for 5 minutes.
      if (item.status === 'applying' && now - new Date(item.claimedAt || 0).getTime() <= LEASE_MS) return;
      const existing = madeBy(item);
      if (existing) {
        // Made already (maybe on another device that lost its connection): only the record is missing.
        resolve(c, item.id, 'applied', existing);
        return;
      }
      next.push(item);
    });
    pending = next;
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
    if (!rows.length) setStatus('');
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
    syncAccount(); // a changed account empties the list, so nothing of the old account is applied
    if (!account) return;
    const targets =
      action === 'accept-all' ? pending.slice() : pending.filter((item) => item.id === button.dataset.id);
    if (!targets.length) return;
    button.disabled = true;
    const gen = generation;
    const outcomes = [];
    for (const item of targets) {
      if (gen !== generation) break;
      const outcome = action === 'dismiss' ? await dismissOne(item) : await applyOne(item);
      outcomes.push(outcome);
      // A failed item stays on screen so it can be tried again.
      if (gen === generation && outcome.result !== 'error') pending = pending.filter((p) => p.id !== item.id);
    }
    if (gen !== generation) return;
    render();
    setStatus(summarize(outcomes));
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
    window.addEventListener('workboard:auth-changed', () => {
      syncAccount();
      poll();
    });
    window.setTimeout(poll, 1500);
  }

  window.WorkBoardAgentInbox = {
    poll,
    pending: () => pending.slice(),
    lastApplied: () => (lastApplied ? { ...lastApplied } : null),
    isAvailable: () => !unavailable,
    account: () => account,
    _reset: () => {
      account = null;
      generation += 1;
      pending = [];
      lastApplied = null;
      unavailable = false;
      polling = false;
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
