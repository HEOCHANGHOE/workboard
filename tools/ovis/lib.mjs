// Work Board agent CLI: shared logic (config, Supabase RPC calls, validation, priority).
// No dependencies. Runs on Node 18+ and Bun.
import { mkdirSync, readFileSync, writeFileSync, chmodSync, lstatSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const DEFAULTS = {
  supabaseUrl: 'https://zsysapxopcxaqvxaqpxe.supabase.co',
  // Public browser key (same as config.js). Data access is still limited by the connection key.
  anonKey:
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InpzeXNhcHhvcGN4YXF2eGFxcHhlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzcyMzAyMjAsImV4cCI6MjA5MjgwNjIyMH0.RWLLGFg8pUwU0RYbojj5M_ZDPx4JRYBcNkZamFsdFow',
  siteUrl: 'https://heochanghoe.github.io/workboard/'
};
export const CHANNELS = ['웍스', '메일', '전화', '회의', '구두', '기타'];
export const STATUSES = ['미진행', '진행중', '대기', '완료'];
export const NOTE_STATES = ['정상', '주의', '지연', '보류'];
export const KINDS = [
  'create_task',
  'update_task',
  'complete_task',
  'delete_task',
  'add_note',
  'create_meeting'
];

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

// ---------- config ----------
export function configPath(home) {
  return join(home, '.workboard', 'agent.json');
}

// The connection key is sent only to a Supabase project over HTTPS: https://<project>.supabase.co
export function checkSupabaseUrl(value) {
  let url;
  try {
    url = new URL(String(value || ''));
  } catch {
    url = null;
  }
  const ok =
    url &&
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    /^[a-z0-9-]+\.supabase\.co$/.test(url.hostname) &&
    (url.pathname === '/' || url.pathname === '') &&
    !url.search &&
    !url.hash;
  if (!ok)
    throw new CliError(
      `Supabase 주소가 올바르지 않습니다: "${String(value || '')}" (https://<프로젝트>.supabase.co 형식만 받습니다)`,
      3
    );
  return `https://${url.hostname}`;
}

const ownUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);

// The key folder and file must be this user's own: no symbolic links, no other owner.
// Returns the lstat result, or null when the path does not exist.
function checkOwnPath(path, kind) {
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new CliError(`${path} 을 확인하지 못했습니다 (${error.code || error.message}).`, 3);
  }
  const wrongKind = kind === 'dir' ? !st.isDirectory() : !st.isFile();
  if (st.isSymbolicLink() || wrongKind)
    throw new CliError(
      `${path} 이 ${kind === 'dir' ? '폴더' : '일반 파일'}가 아닙니다(심볼릭 링크 등). 확인 후 옮기고 다시 실행하세요.`,
      3
    );
  const uid = ownUid();
  if (uid !== null && st.uid !== uid)
    throw new CliError(`${path} 의 소유자가 현재 사용자가 아닙니다. 확인 후 다시 실행하세요.`, 3);
  return st;
}

export function loadConfig(home, { required = true } = {}) {
  const dir = join(home, '.workboard');
  const file = configPath(home);
  checkOwnPath(dir, 'dir');
  const st = checkOwnPath(file, 'file');
  if (!st) {
    if (!required) return null;
    throw new CliError(
      '연결 키가 없습니다. Work Board > 관리 > Ovis 연결에서 키를 만든 뒤 `wb login`으로 등록하세요.',
      3
    );
  }
  // Others must not be able to read the key; tighten it if someone loosened it.
  if (ownUid() !== null && (st.mode & 0o077) !== 0) chmodSync(file, 0o600);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new CliError(`${file} 파일을 읽지 못했습니다. \`wb login\`으로 다시 등록하세요.`, 3);
  }
  return {
    token: String(parsed.token || ''),
    supabaseUrl: checkSupabaseUrl(parsed.supabaseUrl || DEFAULTS.supabaseUrl),
    anonKey: String(parsed.anonKey || DEFAULTS.anonKey),
    siteUrl: String(parsed.siteUrl || DEFAULTS.siteUrl)
  };
}

// Writes the key file in one step: a new 600 file next to it, then rename over the old one.
// A symbolic link or another user's file in the way stops the save instead of being followed.
export function saveConfig(home, cfg) {
  const dir = join(home, '.workboard');
  if (!checkOwnPath(dir, 'dir')) mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkOwnPath(dir, 'dir');
  if (ownUid() !== null) chmodSync(dir, 0o700);
  const file = configPath(home);
  checkOwnPath(file, 'file');
  const temp = join(dir, `.agent.json.${process.pid}.${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(temp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw new CliError(`연결 키를 저장하지 못했습니다 (${error.code || error.message}).`, 3);
  }
  return file;
}

export function isValidToken(token) {
  return /^[A-Za-z0-9_-]{32,200}$/.test(String(token || ''));
}

// ---------- Supabase RPC ----------
export async function rpc(cfg, name, args, fetchImpl = globalThis.fetch) {
  let response;
  try {
    response = await fetchImpl(`${cfg.supabaseUrl}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: {
        apikey: cfg.anonKey,
        Authorization: `Bearer ${cfg.anonKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(args)
    });
  } catch (error) {
    throw new CliError(`Supabase에 연결하지 못했습니다 (${error.message}). 인터넷 연결을 확인하세요.`, 4);
  }
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { message: text };
  }
  if (response.ok) return body;
  const code = body?.code || '';
  const message = body?.message || `HTTP ${response.status}`;
  if (code === '28000' || /invalid agent token/.test(message)) {
    throw new CliError(
      '연결 키가 올바르지 않거나 끊긴 키입니다. Work Board > 관리 > Ovis 연결에서 새 키를 만들어 `wb login`으로 다시 등록하세요.',
      3
    );
  }
  if (code === 'PGRST202' || response.status === 404 || /Could not find the function/i.test(message)) {
    throw new CliError(
      'Supabase에 Work Board 연결용 SQL이 아직 적용되지 않았습니다. OVIS.md의 "1. Supabase 준비"를 먼저 진행하세요.',
      2
    );
  }
  if (code === '54000') throw new CliError(`요청이 너무 많습니다: ${message}`, 1);
  if (code === '22023') throw new CliError(`보낸 내용이 올바르지 않습니다: ${message}`, 1);
  if (/paused|not available|503/.test(message) || response.status === 503) {
    throw new CliError(
      'Supabase 프로젝트가 일시중단된 것 같습니다. Supabase 대시보드에서 Resume project를 눌러 주세요.',
      4
    );
  }
  throw new CliError(`Supabase 오류: ${message}`, 1);
}

// ---------- dates ----------
const pad2 = (n) => String(n).padStart(2, '0');
export function ymd(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function parseDateArg(value, now = new Date()) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  const shift = (days) => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    return ymd(d);
  };
  if (lower === 'today' || text === '오늘') return shift(0);
  if (lower === 'tomorrow' || text === '내일') return shift(1);
  if (text === '모레') return shift(2);
  const rel = /^\+(\d{1,3})$/.exec(text);
  if (rel) return shift(Number(rel[1]));
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]))
      return text;
  }
  throw new CliError(`날짜 형식이 올바르지 않습니다: "${text}" (YYYY-MM-DD, today, tomorrow, +N 중 하나)`);
}

export function parseTimeArg(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (m && Number(m[1]) <= 23 && Number(m[2]) <= 59) return `${pad2(Number(m[1]))}:${m[2]}`;
  throw new CliError(`시간 형식이 올바르지 않습니다: "${text}" (HH:MM, 24시간)`);
}

// ---------- validation ----------
const clip = (value, max) =>
  String(value ?? '')
    .trim()
    .slice(0, max);

function level(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if ([1, 2, 3].includes(n)) return n;
  throw new CliError(`${field}는 1(낮음), 2(보통), 3(높음) 중 하나여야 합니다: "${value}"`);
}

function oneOf(value, list, field) {
  if (value === undefined || value === null || value === '') return undefined;
  const text = String(value).trim();
  if (list.includes(text)) return text;
  throw new CliError(`${field}는 ${list.join(', ')} 중 하나여야 합니다: "${text}"`);
}

function strings(value, maxItems, maxLength) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list
    .map((item) => clip(item, maxLength))
    .filter(Boolean)
    .slice(0, maxItems);
}

function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== ''));
}

function taskFields(input, now, { requireName }) {
  const name = clip(input.name, 200);
  if (requireName && !name) throw new CliError('업무명(name)이 비어 있습니다.');
  return compact({
    name: name || undefined,
    project: input.project === undefined ? undefined : clip(input.project, 80),
    dueDate:
      input.dueDate === undefined && input.due === undefined
        ? undefined
        : parseDateArg(input.dueDate ?? input.due, now),
    dueTime:
      input.dueTime === undefined && input.time === undefined
        ? undefined
        : parseTimeArg(input.dueTime ?? input.time),
    channel: oneOf(input.channel, CHANNELS, '채널'),
    status: oneOf(input.status, STATUSES, '상태'),
    impact: level(input.impact, '영향도'),
    urgency: level(input.urgency, '긴급도'),
    linkage: level(input.linkage, '연결도'),
    description:
      input.description === undefined && input.desc === undefined
        ? undefined
        : clip(input.description ?? input.desc, 4000),
    outcome: input.outcome === undefined ? undefined : clip(input.outcome, 2000)
  });
}

function requireId(input) {
  const id = clip(input.id ?? input.taskId, 120);
  if (!id) throw new CliError('업무 ID가 필요합니다. `wb list`로 ID를 확인하세요.');
  return id;
}

// Turns loose input into an inbox item. Throws CliError with a Korean message when invalid.
export function normalizeItem(kind, input = {}, now = new Date()) {
  if (!KINDS.includes(kind)) throw new CliError(`알 수 없는 종류입니다: ${kind}`);
  const reason = input.reason === undefined ? undefined : clip(input.reason, 300);
  let payload;
  if (kind === 'create_task') {
    payload = taskFields(input, now, { requireName: true });
  } else if (kind === 'update_task') {
    const changes = taskFields(input, now, { requireName: false });
    if (!Object.keys(changes).length)
      throw new CliError('바꿀 내용이 없습니다. 예: --status 진행중 --due 2026-12-24');
    payload = { taskId: requireId(input), changes, ...compact({ reason }) };
  } else if (kind === 'complete_task') {
    payload = {
      taskId: requireId(input),
      ...compact({ outcome: input.outcome === undefined ? undefined : clip(input.outcome, 2000), reason })
    };
  } else if (kind === 'delete_task') {
    if (!reason) throw new CliError('삭제 제안에는 이유(--reason)가 필요합니다.');
    payload = { taskId: requireId(input), reason };
  } else if (kind === 'add_note') {
    const project = clip(input.project, 80);
    if (!project) throw new CliError('프로젝트 이름이 필요합니다.');
    const fields = compact({
      progress: clip(input.progress, 1000),
      next: clip(input.next, 1000),
      issue: clip(input.issue, 1000),
      memo: clip(input.memo, 1000),
      status: oneOf(input.status ?? input.state, NOTE_STATES, '프로젝트 상태')
    });
    if (!Object.keys(fields).length)
      throw new CliError('운영노트에 넣을 내용이 없습니다 (--progress, --next, --issue, --memo, --state).');
    payload = { project, ...fields };
  } else {
    const title = clip(input.title, 200);
    if (!title) throw new CliError('회의 제목(title)이 필요합니다.');
    const actionItems = (Array.isArray(input.actionItems) ? input.actionItems : [])
      .map((item) =>
        compact({
          name: clip(item?.name ?? item?.text, 200),
          owner: clip(item?.owner, 40),
          dueDate: item?.dueDate || item?.due ? parseDateArg(item.dueDate ?? item.due, now) : undefined,
          mine: item?.mine === false ? false : true
        })
      )
      .filter((item) => item.name)
      .slice(0, 60);
    payload = compact({
      title,
      date: parseDateArg(input.date || 'today', now),
      project: clip(input.project, 80),
      summary: strings(input.summary, 12, 600),
      decisions: strings(input.decisions, 40, 600),
      openIssues: strings(input.openIssues ?? input.issues, 40, 600),
      actionItems,
      participants: strings(input.participants, 30, 40)
    });
  }
  const size = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (size > 20000) throw new CliError(`내용이 너무 깁니다 (${size}바이트, 최대 20000). 나눠서 보내세요.`);
  return { kind, payload };
}

// ---------- priority (same rules as app.js) ----------
function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function dueDistance(task, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(task?.dueDate || '')) return null;
  const [y, m, d] = task.dueDate.split('-').map(Number);
  return Math.round((startOfDay(new Date(y, m - 1, d)) - startOfDay(now)) / 86400000);
}

function inputs(task) {
  const lv = (value, fallback) => ([1, 2, 3].includes(Number(value)) ? Number(value) : fallback);
  const p = task?.priority;
  return {
    impact: lv(task?.impact, p === '상' ? 3 : p === '하' ? 1 : 2),
    urgency: lv(task?.urgency, p === '상' ? 3 : p === '하' ? 1 : 2),
    linkage: lv(task?.linkage, p === '상' ? 2 : 1)
  };
}

export function priorityScore(task, now = new Date()) {
  if (task?.status === '완료') return 0;
  const { impact, urgency, linkage } = inputs(task);
  const distance = dueDistance(task, now);
  let weight = 0;
  let floor = 0;
  if (distance != null) {
    weight = distance <= 0 ? 8 : distance === 1 ? 5 : distance <= 3 ? 3 : distance <= 7 ? 1 : 0;
    floor =
      distance <= 0
        ? 13
        : distance === 1
          ? 10
          : distance <= 3
            ? 8
            : distance <= 7
              ? 6
              : distance <= 14
                ? 4
                : 0;
  }
  let score = impact + urgency + linkage + weight;
  if (distance != null && distance >= 4) score = Math.min(score, 9);
  return Math.max(score, floor);
}

export function priorityLabel(task, now = new Date()) {
  const s = priorityScore(task, now);
  return s >= 13
    ? 'Critical'
    : s >= 10
      ? 'Urgent'
      : s >= 8
        ? 'High'
        : s >= 6
          ? 'Focus'
          : s >= 4
            ? 'Watch'
            : 'Later';
}

export function sortByPriority(tasks, now = new Date()) {
  const rank = (task) => {
    if (task.status === '완료') return -1;
    const distance = dueDistance(task, now);
    let score = priorityScore(task, now) * 10;
    if (distance != null && distance < 0) score += 40;
    else if (distance === 0) score += 35;
    else if (distance === 1) score += 30;
    else if (distance != null && distance <= 3) score += 20;
    else if (distance != null && distance <= 7) score += 8;
    if (task.status === '진행중') score += 3;
    return score;
  };
  return [...tasks].sort(
    (a, b) => rank(b) - rank(a) || String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999'))
  );
}

export function ddayLabel(task, now = new Date()) {
  const d = dueDistance(task, now);
  if (d == null) return '';
  if (d < 0) return `D+${-d}`;
  if (d === 0) return 'D-DAY';
  return `D-${d}`;
}

export function formatTaskLine(task, now = new Date()) {
  const due = task.dueDate
    ? `${task.dueDate}${task.dueTime ? ` ${task.dueTime}` : ''} (${ddayLabel(task, now)})`
    : '마감 없음';
  const project = task.project ? `[${task.project}] ` : '';
  return `${priorityLabel(task, now).padEnd(8)} ${task.status.padEnd(3)}  ${project}${task.name}  · ${due}  · ${task.channel || '기타'}  · id:${task.id}`;
}
