#!/usr/bin/env node
// wb — Work Board command line for coding agents (Claude Code, Codex) running in Ovis.
// Reads Work Board data and leaves items in the Work Board inbox with a personal connection key.
// New tasks and meetings appear in Work Board right away; edits wait for "반영" in the app.
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { readFileSync, existsSync, statSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CliError,
  DEFAULTS,
  checkSupabaseUrl,
  CHANNELS,
  STATUSES,
  loadConfig,
  saveConfig,
  isValidToken,
  rpc,
  normalizeItem,
  sortByPriority,
  priorityLabel,
  dueDistance,
  ddayLabel,
  formatTaskLine,
  ymd
} from './lib.mjs';

const HELP = `wb — Work Board 연결 도구

연결
  wb login                 연결 키 등록 (실행 후 키를 붙여넣고 Enter)
  wb status                연결 상태와 업무 요약

읽기
  wb today                 오늘 볼 업무 (지연·오늘 마감·임박·진행중, 우선순위 순)
  wb list [--project 이름] [--status 진행중|all] [--search 글자] [--limit N]
  wb projects              프로젝트별 업무 수와 운영노트 상태
  wb show <업무ID>          업무 상세
  wb week [--offset -1]    이번 주(월~일) 업무·회의 요약 (주간보고 초안용)
  wb inbox                 최근 보낸 항목과 처리 상태
  (읽기 명령 모두 --json 지원)

쓰기 (Work Board 받은 편지함으로 보냄)
  wb add --name "업무" [--project P] [--due YYYY-MM-DD|today|tomorrow|+N] [--time HH:MM]
         [--channel ${CHANNELS.join('|')}] [--status ${STATUSES.join('|')}]
         [--impact 1-3] [--urgency 1-3] [--linkage 1-3] [--desc 설명]
  wb add --json <파일|->   여러 건 한 번에 (JSON 배열)          → 바로 등록
  wb update <업무ID> [위와 같은 항목] [--reason 이유]           → 반영 대기
  wb done <업무ID> [--outcome 성과]                             → 반영 대기
  wb delete <업무ID> --reason 이유                              → 반영 대기
  wb note <프로젝트> [--progress] [--next] [--issue] [--memo] [--state 정상|주의|지연|보류] → 반영 대기
  wb meeting --json <파일|->  회의록 (title, date, project, summary[], decisions[],
                              actionItems[{name, owner, dueDate, mine}], openIssues[])  → 바로 등록

패널
  wb serve [--port 4173] [--dir 폴더]   Work Board를 http://localhost:4173 에 띄움 (Ovis 패널용)
`;

// ---------- argument parsing ----------
export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && (!next.startsWith('--') || next === '-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

// Reads one line from a terminal without echoing it, so the key does not stay on screen.
function readHiddenLine(io) {
  return new Promise((resolveLine) => {
    const rl = createInterface({ input: io.stdin, output: io.stderr, terminal: true });
    rl._writeToOutput = () => {};
    rl.question('', (answer) => {
      rl.close();
      io.stderr.write('\n');
      resolveLine(answer);
    });
  });
}

async function readStdin(io) {
  if (typeof io.stdin === 'string') return io.stdin;
  const chunks = [];
  for await (const chunk of io.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonArg(value, io) {
  if (value === true || value === undefined)
    throw new CliError('--json 다음에 파일 경로나 -(표준입력)를 적으세요.');
  let text;
  if (value === '-') {
    text = await readStdin(io);
  } else {
    const file = resolve(io.cwd || process.cwd(), String(value));
    if (!existsSync(file)) throw new CliError(`파일이 없습니다: ${file}`);
    text = readFileSync(file, 'utf8');
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new CliError(`JSON을 읽지 못했습니다: ${error.message}`);
  }
}

// ---------- data helpers ----------
async function readBoard(cfg, io) {
  const result = await rpc(cfg, 'work_board_agent_read', { p_token: cfg.token }, io.fetch);
  const data = result?.data || {};
  return {
    updatedAt: result?.updated_at || null,
    tasks: Array.isArray(data.tasks) ? data.tasks.filter((t) => t && t.id && t.name) : [],
    meetings: Array.isArray(data.meetings) ? data.meetings : [],
    projectNotes: data.projectNotes && typeof data.projectNotes === 'object' ? data.projectNotes : {},
    projectOrder: Array.isArray(data.projectOrder) ? data.projectOrder : [],
    inbox: Array.isArray(result?.inbox) ? result.inbox : []
  };
}

function findTask(board, id) {
  const task = board.tasks.find((t) => String(t.id) === String(id));
  if (!task)
    throw new CliError(`업무를 찾을 수 없습니다: ${id} (\`wb list --status all\`로 ID를 확인하세요)`);
  return task;
}

async function submit(cfg, io, items) {
  const result = await rpc(cfg, 'work_board_agent_submit', { p_token: cfg.token, p_items: items }, io.fetch);
  return result?.accepted ?? items.length;
}

function out(io, text = '') {
  io.stdout.write(`${text}\n`);
}

function printJson(io, value) {
  out(io, JSON.stringify(value, null, 2));
}

const KIND_LABELS = {
  create_task: '새 업무',
  update_task: '업무 수정',
  complete_task: '완료 처리',
  delete_task: '업무 삭제',
  add_note: '운영노트',
  create_meeting: '회의록'
};
const STATUS_LABELS = {
  new: '전달 대기',
  pending: '반영 대기',
  applying: '처리 중',
  applied: '반영됨',
  dismissed: '무시됨'
};

function weekRange(now, offset) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = (start.getDay() + 6) % 7; // Monday = 0
  start.setDate(start.getDate() - day + offset * 7);
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  return { from: ymd(start), to: ymd(end) };
}

// ---------- commands ----------
const commands = {
  async help(ctx) {
    out(ctx.io, HELP);
    return 0;
  },

  async login({ io, flags }) {
    if (io.isTTY)
      io.stderr.write('Work Board > 관리 > Ovis 연결에서 만든 연결 키를 붙여넣고 Enter를 누르세요:\n');
    const input = io.isTTY ? await readHiddenLine(io) : await readStdin(io);
    const token =
      input
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) || '';
    if (!isValidToken(token))
      throw new CliError('연결 키 형식이 올바르지 않습니다. 앱에서 복사한 키 전체를 붙여넣으세요.');
    const cfg = {
      token,
      // The key is sent only to a Supabase project over HTTPS (see checkSupabaseUrl).
      supabaseUrl: checkSupabaseUrl(flags.url || DEFAULTS.supabaseUrl),
      anonKey: String(flags['anon-key'] || DEFAULTS.anonKey),
      siteUrl: String(flags.site || DEFAULTS.siteUrl)
    };
    let board = null;
    try {
      board = await readBoard(cfg, io);
    } catch (error) {
      if (error.exitCode === 2) {
        const file = saveConfig(io.home, cfg);
        out(io, `키를 저장했습니다 (${file}).`);
        throw error;
      }
      throw error;
    }
    const file = saveConfig(io.home, cfg);
    out(
      io,
      `연결했습니다. 업무 ${board.tasks.length}건을 읽었습니다. 키는 ${file}에 저장했습니다 (본인만 읽기 가능).`
    );
    return 0;
  },

  async status({ io, cfg, flags }) {
    const board = await readBoard(cfg, io);
    const open = board.tasks.filter((t) => t.status !== '완료');
    const counts = Object.fromEntries(
      STATUSES.map((s) => [s, board.tasks.filter((t) => t.status === s).length])
    );
    const waiting = board.inbox.filter((i) => ['new', 'pending', 'applying'].includes(i.status)).length;
    const overdue = open.filter((t) => (dueDistance(t, io.now()) ?? 1) < 0).length;
    const summary = {
      connected: true,
      updatedAt: board.updatedAt,
      tasks: board.tasks.length,
      counts,
      overdue,
      inboxWaiting: waiting
    };
    if (flags.json) return printJson(io, summary), 0;
    out(
      io,
      `연결됨 · 업무 ${board.tasks.length}건 (진행중 ${counts['진행중']}, 미진행 ${counts['미진행']}, 대기 ${counts['대기']}, 완료 ${counts['완료']})`
    );
    out(io, `지연 ${overdue}건 · 앱에서 처리 기다리는 항목 ${waiting}건`);
    out(
      io,
      `마지막 동기화: ${board.updatedAt ? new Date(board.updatedAt).toLocaleString('ko-KR') : '아직 없음 (앱에서 Google 로그인 필요)'}`
    );
    return 0;
  },

  async today({ io, cfg, flags }) {
    const now = io.now();
    const board = await readBoard(cfg, io);
    const picked = sortByPriority(
      board.tasks.filter((t) => {
        if (t.status === '완료') return false;
        const d = dueDistance(t, now);
        return t.status === '진행중' || (d != null && d <= 3);
      }),
      now
    ).slice(0, Number(flags.limit) || 15);
    if (flags.json)
      return (
        printJson(
          io,
          picked.map((t) => ({ ...t, priorityLabel: priorityLabel(t, now), dday: ddayLabel(t, now) }))
        ),
        0
      );
    if (!picked.length) {
      out(io, '오늘 챙길 업무가 없습니다 (지연·3일 내 마감·진행중 없음).');
      return 0;
    }
    out(io, `오늘 볼 업무 ${picked.length}건 (${ymd(now)})`);
    picked.forEach((t, i) => out(io, `${String(i + 1).padStart(2)}. ${formatTaskLine(t, now)}`));
    return 0;
  },

  async list({ io, cfg, flags }) {
    const now = io.now();
    const board = await readBoard(cfg, io);
    let list = board.tasks;
    const status = flags.status === true ? '' : String(flags.status || '');
    if (status && status !== 'all') {
      const wanted = status.split(',').map((s) => s.trim());
      list = list.filter((t) => wanted.includes(t.status));
    } else if (!status) {
      list = list.filter((t) => t.status !== '완료');
    }
    if (flags.project && flags.project !== true)
      list = list.filter((t) => (t.project || '') === String(flags.project));
    if (flags.search && flags.search !== true) {
      const q = String(flags.search).toLowerCase();
      list = list.filter((t) => `${t.name} ${t.description || ''}`.toLowerCase().includes(q));
    }
    list = sortByPriority(list, now).slice(0, Number(flags.limit) || 100);
    if (flags.json)
      return (
        printJson(
          io,
          list.map((t) => ({ ...t, priorityLabel: priorityLabel(t, now), dday: ddayLabel(t, now) }))
        ),
        0
      );
    if (!list.length) return out(io, '조건에 맞는 업무가 없습니다.'), 0;
    list.forEach((t) => out(io, formatTaskLine(t, now)));
    out(io, `\n${list.length}건`);
    return 0;
  },

  async projects({ io, cfg, flags }) {
    const board = await readBoard(cfg, io);
    const names = new Set([...board.projectOrder, ...board.tasks.map((t) => t.project).filter(Boolean)]);
    const rows = [...names].map((name) => {
      const tasks = board.tasks.filter((t) => t.project === name);
      const note = board.projectNotes[name] || {};
      return {
        name,
        open: tasks.filter((t) => t.status !== '완료').length,
        done: tasks.filter((t) => t.status === '완료').length,
        noteStatus: note.status || '',
        next:
          String(note.next || '')
            .split('\n')
            .filter(Boolean)
            .pop() || ''
      };
    });
    if (flags.json) return printJson(io, rows), 0;
    if (!rows.length) return out(io, '프로젝트가 없습니다.'), 0;
    rows.forEach((r) =>
      out(
        io,
        `${r.name}  · 진행 ${r.open} / 완료 ${r.done}${r.noteStatus ? `  · 상태 ${r.noteStatus}` : ''}${r.next ? `  · 다음: ${r.next}` : ''}`
      )
    );
    return 0;
  },

  async show({ io, cfg, positional, flags }) {
    if (!positional[0]) throw new CliError('업무 ID를 적으세요. 예: wb show task_123');
    const now = io.now();
    const task = findTask(await readBoard(cfg, io), positional[0]);
    if (flags.json) return printJson(io, { ...task, priorityLabel: priorityLabel(task, now) }), 0;
    out(io, formatTaskLine(task, now));
    [
      ['상세', task.description],
      ['성과', task.outcome],
      ['시사점', task.learning]
    ].forEach(([label, value]) => {
      if (value) out(io, `${label}: ${value}`);
    });
    out(
      io,
      `영향도 ${task.impact ?? '-'} · 긴급도 ${task.urgency ?? '-'} · 연결도 ${task.linkage ?? '-'} · 등록 ${String(task.createdAt || '').slice(0, 10)}`
    );
    return 0;
  },

  async week({ io, cfg, flags }) {
    const now = io.now();
    const { from, to } = weekRange(now, Number(flags.offset) || 0);
    const board = await readBoard(cfg, io);
    const inWeek = (date) => date && date >= from && date <= to;
    const due = board.tasks.filter((t) => inWeek(t.dueDate));
    const result = {
      from,
      to,
      done: due.filter((t) => t.status === '완료'),
      open: sortByPriority(
        due.filter((t) => t.status !== '완료'),
        now
      ),
      inProgress: sortByPriority(
        board.tasks.filter((t) => t.status === '진행중' && !inWeek(t.dueDate)),
        now
      ),
      meetings: board.meetings.filter((m) => inWeek(m.date)),
      projectNotes: board.projectNotes
    };
    if (flags.json) return printJson(io, result), 0;
    out(io, `주간 범위 ${from} ~ ${to}`);
    out(io, `\n[이번 주 마감 · 완료 ${result.done.length}건]`);
    result.done.forEach((t) =>
      out(io, `- [${t.project || '미분류'}] ${t.name}${t.outcome ? ` → ${t.outcome}` : ''}`)
    );
    out(io, `\n[이번 주 마감 · 미완료 ${result.open.length}건]`);
    result.open.forEach((t) => out(io, `- [${t.project || '미분류'}] ${t.name} (${t.status}, ${t.dueDate})`));
    out(io, `\n[기타 진행중 ${result.inProgress.length}건]`);
    result.inProgress.forEach((t) =>
      out(io, `- [${t.project || '미분류'}] ${t.name}${t.dueDate ? ` (마감 ${t.dueDate})` : ''}`)
    );
    out(io, `\n[회의 ${result.meetings.length}건]`);
    result.meetings.forEach((m) => out(io, `- ${m.date} ${m.title}${m.project ? ` [${m.project}]` : ''}`));
    return 0;
  },

  async inbox({ io, cfg, flags }) {
    const board = await readBoard(cfg, io);
    if (flags.json) return printJson(io, board.inbox), 0;
    if (!board.inbox.length) return out(io, '보낸 항목이 없습니다.'), 0;
    board.inbox.forEach((i) => {
      const what = i.payload?.name || i.payload?.title || i.payload?.project || i.payload?.taskId || '';
      out(
        io,
        `${String(i.created_at || '')
          .slice(0, 16)
          .replace(
            'T',
            ' '
          )}  ${STATUS_LABELS[i.status] || i.status}  ${KIND_LABELS[i.kind] || i.kind}  ${what}${i.note ? `  (${i.note})` : ''}`
      );
    });
    return 0;
  },

  async add({ io, cfg, flags }) {
    const now = io.now();
    const raw = flags.json !== undefined ? await readJsonArg(flags.json, io) : [flags];
    const list = Array.isArray(raw) ? raw : [raw];
    if (!list.length) throw new CliError('등록할 업무가 없습니다.');
    if (list.length > 50) throw new CliError('한 번에 50건까지 보낼 수 있습니다.');
    const items = list.map((input) => normalizeItem('create_task', input, now));
    const count = await submit(cfg, io, items);
    out(io, `업무 ${count}건을 보냈습니다. Work Board가 열려 있으면 바로 등록됩니다 (되돌리기 가능).`);
    items.forEach((i) =>
      out(
        io,
        `- ${i.payload.project ? `[${i.payload.project}] ` : ''}${i.payload.name}${i.payload.dueDate ? ` · ${i.payload.dueDate}${i.payload.dueTime ? ` ${i.payload.dueTime}` : ''}` : ''}`
      )
    );
    return 0;
  },

  async update({ io, cfg, positional, flags }) {
    const board = await readBoard(cfg, io);
    const task = findTask(board, positional[0] || flags.id);
    const item = normalizeItem('update_task', { ...flags, id: task.id }, io.now());
    await submit(cfg, io, [item]);
    out(
      io,
      `"${task.name}" 수정 제안을 보냈습니다. Work Board 홈의 Claude 제안에서 반영을 눌러야 적용됩니다.`
    );
    return 0;
  },

  async done({ io, cfg, positional, flags }) {
    const board = await readBoard(cfg, io);
    const task = findTask(board, positional[0] || flags.id);
    if (task.status === '완료') return out(io, `"${task.name}"은 이미 완료 상태입니다.`), 0;
    await submit(cfg, io, [normalizeItem('complete_task', { ...flags, id: task.id }, io.now())]);
    out(io, `"${task.name}" 완료 제안을 보냈습니다. Work Board에서 반영을 눌러야 적용됩니다.`);
    return 0;
  },

  async delete({ io, cfg, positional, flags }) {
    const board = await readBoard(cfg, io);
    const task = findTask(board, positional[0] || flags.id);
    await submit(cfg, io, [normalizeItem('delete_task', { ...flags, id: task.id }, io.now())]);
    out(io, `"${task.name}" 삭제 제안을 보냈습니다. Work Board에서 반영을 눌러야 삭제됩니다.`);
    return 0;
  },

  async note({ io, cfg, positional, flags }) {
    const item = normalizeItem('add_note', { ...flags, project: positional[0] || flags.project }, io.now());
    await submit(cfg, io, [item]);
    out(
      io,
      `"${item.payload.project}" 운영노트 추가 제안을 보냈습니다. Work Board에서 반영을 눌러야 적용됩니다.`
    );
    return 0;
  },

  async meeting({ io, cfg, flags }) {
    const raw = await readJsonArg(flags.json, io);
    const list = Array.isArray(raw) ? raw : [raw];
    if (!list.length || list.length > 10) throw new CliError('회의록은 한 번에 1~10건까지 보낼 수 있습니다.');
    const items = list.map((input) => normalizeItem('create_meeting', input, io.now()));
    await submit(cfg, io, items);
    items.forEach((i) => {
      const mine = (i.payload.actionItems || []).filter((a) => a.mine !== false).length;
      out(
        io,
        `회의록 "${i.payload.title}" (${i.payload.date})을 보냈습니다.${mine ? ` 내 액션아이템 ${mine}건은 업무로 등록됩니다.` : ''}`
      );
    });
    return 0;
  },

  async serve({ io, flags }) {
    const server = startServer({
      port: Number(flags.port) || 4173,
      dir: flags.dir && flags.dir !== true ? resolve(io.cwd || process.cwd(), String(flags.dir)) : '',
      site: String(flags.site || loadConfig(io.home, { required: false })?.siteUrl || DEFAULTS.siteUrl),
      fetchImpl: io.fetch,
      log: (line) => io.stderr.write(`${line}\n`)
    });
    await new Promise((resolveListen, reject) => {
      server.once('listening', resolveListen);
      server.once('error', (error) =>
        reject(
          new CliError(
            error.code === 'EADDRINUSE'
              ? `포트 ${flags.port || 4173}을 이미 쓰고 있습니다. --port로 다른 번호를 주세요.`
              : error.message
          )
        )
      );
    });
    const { port } = server.address();
    out(io, `Work Board: http://localhost:${port}/`);
    out(
      io,
      'Ovis 패널에서 열려면: Settings → File viewer → Web links를 panel로 두고 위 주소를 누르세요. 끝내려면 Ctrl+C.'
    );
    if (io.keepAlive === false) return server;
    await new Promise(() => {});
    return 0;
  }
};

// ---------- local server for the Ovis panel ----------
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

// Only this computer's own names are accepted in the Host header. A web page that points its
// own domain at 127.0.0.1 (DNS rebinding) therefore cannot read anything through this server.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
export function isLocalHost(hostHeader, port) {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(String(hostHeader || '').toLowerCase());
  if (!m || !LOCAL_HOSTS.has(m[1])) return false;
  return !m[2] || Number(m[2]) === Number(port);
}

// The page's CSP asks browsers to upgrade http requests to https. That is right on
// GitHub Pages but breaks http://localhost, so it is removed from pages served here.
export function adaptHtml(body) {
  return Buffer.from(body.toString('utf8').replace(/;\s*upgrade-insecure-requests/g, ''), 'utf8');
}

export function startServer({
  port = 4173,
  dir = '',
  site = DEFAULTS.siteUrl,
  fetchImpl = globalThis.fetch,
  log = () => {}
}) {
  const cache = new Map();
  const base = site.endsWith('/') ? site : `${site}/`;
  const root = dir ? realpathSync(dir) : '';
  const server = createServer(async (req, res) => {
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        ...extra
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return send(405, 'text/plain; charset=utf-8', 'Method not allowed');
    if (!isLocalHost(req.headers.host, server.address()?.port))
      return send(403, 'text/plain; charset=utf-8', 'Forbidden host');
    let pathname;
    let search = '';
    try {
      const url = new URL(req.url, 'http://localhost');
      pathname = decodeURIComponent(url.pathname);
      if (pathname.endsWith('/')) pathname += 'index.html';
      if (pathname.includes('\0') || pathname.split('/').includes('..')) throw new Error('bad path');
      search = url.search;
    } catch {
      return send(400, 'text/plain; charset=utf-8', 'Bad request');
    }
    // Hidden names (.git, .env, ...) are never served.
    if (pathname.split('/').some((part) => part.startsWith('.')))
      return send(404, 'text/plain; charset=utf-8', 'Not found');
    const known = TYPES[extname(pathname).toLowerCase()];
    const type = known || 'application/octet-stream';
    if (root) {
      // A local folder serves only what the app loads: files at its top level with a known type.
      // Sub-folders (tools, tests, node_modules, docs) and other files (.md, .sql, .sh) are not served.
      if (!known || pathname.lastIndexOf('/') !== 0)
        return send(404, 'text/plain; charset=utf-8', 'Not found');
      const file = resolve(root, `.${pathname}`);
      if (file !== root && !file.startsWith(root + sep))
        return send(403, 'text/plain; charset=utf-8', 'Forbidden');
      if (!existsSync(file) || !statSync(file).isFile())
        return send(404, 'text/plain; charset=utf-8', 'Not found');
      let real;
      try {
        real = realpathSync(file);
      } catch {
        return send(404, 'text/plain; charset=utf-8', 'Not found');
      }
      if (!real.startsWith(root + sep)) return send(403, 'text/plain; charset=utf-8', 'Forbidden');
      const content = readFileSync(real);
      return send(200, type, type.startsWith('text/html') ? adaptHtml(content) : content);
    }
    const target = base + pathname.replace(/^\//, '') + search;
    const cached = cache.get(target);
    if (cached && Date.now() - cached.at < 5 * 60 * 1000)
      return send(cached.status, cached.type, cached.body);
    try {
      const response = await fetchImpl(target);
      const contentType = response.headers.get('content-type') || type;
      const raw = Buffer.from(await response.arrayBuffer());
      const body = contentType.startsWith('text/html') ? adaptHtml(raw) : raw;
      const entry = { status: response.status, type: contentType, body, at: Date.now() };
      if (response.ok) cache.set(target, entry);
      return send(entry.status, entry.type, entry.body);
    } catch (error) {
      log(`가져오기 실패: ${target} (${error.message})`);
      if (cached) return send(cached.status, cached.type, cached.body);
      return send(502, 'text/plain; charset=utf-8', 'Work Board 사이트에 연결하지 못했습니다.');
    }
  });
  server.listen(port, '127.0.0.1');
  return server;
}

// ---------- entry ----------
const NEEDS_CONFIG = new Set([
  'status',
  'today',
  'list',
  'projects',
  'show',
  'week',
  'inbox',
  'add',
  'update',
  'done',
  'delete',
  'note',
  'meeting'
]);

export async function run(argv, io) {
  const fullIo = {
    home: homedir(),
    now: () => new Date(),
    fetch: globalThis.fetch,
    cwd: process.cwd(),
    ...io
  };
  const { positional, flags } = parseArgs(argv);
  const name = positional.shift() || 'help';
  const command = commands[name === '-h' || name === '--help' ? 'help' : name];
  try {
    if (!command) throw new CliError(`모르는 명령입니다: ${name}\n\n${HELP}`);
    if (flags.help) return commands.help({ io: fullIo });
    const cfg = NEEDS_CONFIG.has(name) ? loadConfig(fullIo.home) : null;
    const result = await command({ io: fullIo, cfg, positional, flags });
    return typeof result === 'number' ? result : 0;
  } catch (error) {
    if (error instanceof CliError) {
      fullIo.stderr.write(`${error.message}\n`);
      return error.exitCode;
    }
    fullIo.stderr.write(`예상하지 못한 오류: ${error.stack || error.message}\n`);
    return 1;
  }
}

const isMain = (() => {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const code = await run(process.argv.slice(2), {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    isTTY: Boolean(process.stdin.isTTY)
  });
  process.exitCode = code;
}
