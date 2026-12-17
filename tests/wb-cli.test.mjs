// Tests for tools/ovis/wb.mjs with a fake Supabase. Run: node tests/wb-cli.test.mjs
import { mkdtempSync, statSync, existsSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { run, startServer } from '../tools/ovis/wb.mjs';
import { normalizeItem, priorityLabel } from '../tools/ovis/lib.mjs';

let failed = 0;
let total = 0;
function check(name, ok, detail = '') {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
}

const NOW = new Date(2026, 11, 18, 9, 0, 0); // Fri 2026-12-18 09:00 local
const TOKEN = 'k'.repeat(43);
const ymd = (offset) => {
  const d = new Date(NOW);
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const TASKS = [
  {
    id: 't_far',
    name: '먼 미래 업무',
    status: '미진행',
    dueDate: ymd(20),
    impact: 1,
    urgency: 1,
    linkage: 1
  },
  {
    id: 't_late',
    name: '지연된 업무',
    status: '미진행',
    dueDate: ymd(-2),
    impact: 2,
    urgency: 2,
    linkage: 1,
    project: 'VAMS'
  },
  {
    id: 't_today',
    name: '오늘 마감',
    status: '진행중',
    dueDate: ymd(0),
    dueTime: '17:00',
    impact: 3,
    urgency: 3,
    linkage: 2
  },
  { id: 't_soon', name: '모레 마감', status: '미진행', dueDate: ymd(2), impact: 2, urgency: 2, linkage: 1 },
  {
    id: 't_doing',
    name: '마감 없는 진행중',
    status: '진행중',
    dueDate: '',
    impact: 2,
    urgency: 1,
    linkage: 1
  },
  { id: 't_done', name: '끝난 업무', status: '완료', dueDate: ymd(-1), impact: 3, urgency: 3, linkage: 3 }
];

function fakeSupabase({ readError, submitError } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const name = url.split('/rpc/')[1];
    const body = JSON.parse(init.body);
    calls.push({ name, body, headers: init.headers });
    const reply = (status, value) => ({ ok: status < 300, status, text: async () => JSON.stringify(value) });
    if (name === 'work_board_agent_read') {
      if (readError) return reply(readError.status, readError.body);
      return reply(200, {
        updated_at: '2026-12-18T00:00:00Z',
        data: {
          tasks: TASKS,
          meetings: [{ id: 'm1', title: '주간 회의', date: ymd(-1) }],
          projectNotes: { VAMS: { status: '주의', next: '[12.16] 재발급' } },
          projectOrder: ['VAMS']
        },
        inbox: [
          {
            id: 'i1',
            kind: 'create_task',
            status: 'applied',
            payload: { name: '예전 업무' },
            created_at: '2026-12-17T01:00:00Z'
          }
        ]
      });
    }
    if (name === 'work_board_agent_submit') {
      if (submitError) return reply(submitError.status, submitError.body);
      return reply(200, { accepted: body.p_items.length, ids: body.p_items.map((_, i) => `id${i}`) });
    }
    return reply(404, { code: 'PGRST202', message: 'Could not find the function' });
  };
  return { fetch, calls };
}

function makeHome(withConfig = true) {
  const home = mkdtempSync(join(tmpdir(), 'wb-home-'));
  if (withConfig) {
    mkdirSync(join(home, '.workboard'), { recursive: true });
    writeFileSync(join(home, '.workboard', 'agent.json'), JSON.stringify({ token: TOKEN }));
  }
  return home;
}

async function cli(argv, { home = makeHome(), supa = fakeSupabase(), stdin = '' } = {}) {
  let stdout = '';
  let stderr = '';
  const code = await run(argv, {
    home,
    now: () => new Date(NOW),
    fetch: supa.fetch,
    stdin,
    stdout: { write: (t) => (stdout += t) },
    stderr: { write: (t) => (stderr += t) },
    cwd: home
  });
  return { code, stdout, stderr, calls: supa.calls, home };
}

// --- login ---
{
  const home = makeHome(false);
  const r = await cli(['login'], { home, stdin: `${TOKEN}\n` });
  const file = join(home, '.workboard', 'agent.json');
  check(
    'login saves the key and reports the task count',
    r.code === 0 && existsSync(file) && /업무 6건/.test(r.stdout),
    r.stderr
  );
  check(
    'login file is readable only by the user (600)',
    existsSync(file) && (statSync(file).mode & 0o777) === 0o600
  );
  check(
    'login sends the key in the body, not the URL',
    r.calls[0] &&
      !r.calls.some((c) => JSON.stringify(c.headers).includes(TOKEN)) &&
      r.calls[0].body.p_token === TOKEN
  );
}
{
  const r = await cli(['login'], { home: makeHome(false), stdin: 'short\n' });
  check('login rejects a malformed key without calling Supabase', r.code === 1 && r.calls.length === 0);
}
{
  const home = makeHome(false);
  const supa = fakeSupabase({
    readError: {
      status: 404,
      body: { code: 'PGRST202', message: 'Could not find the function public.work_board_agent_read' }
    }
  });
  const r = await cli(['login'], { home, supa, stdin: TOKEN });
  check(
    'login before the SQL is applied: exit 2, explains the setup step, keeps the key',
    r.code === 2 && /SQL/.test(r.stderr) && existsSync(join(home, '.workboard', 'agent.json'))
  );
}
{
  const home = makeHome(false);
  const supa = fakeSupabase({
    readError: { status: 400, body: { code: '28000', message: 'invalid agent token' } }
  });
  const r = await cli(['login'], { home, supa, stdin: TOKEN });
  check(
    'login with a revoked key: exit 3, nothing saved',
    r.code === 3 && /연결 키/.test(r.stderr) && !existsSync(join(home, '.workboard', 'agent.json'))
  );
}

// --- reading ---
{
  const r = await cli(['today']);
  const order = ['지연된 업무', '오늘 마감', '모레 마감', '마감 없는 진행중'].map((n) => r.stdout.indexOf(n));
  check(
    'today lists overdue, due today, due soon and in-progress tasks in priority order',
    r.code === 0 && order.every((p) => p > 0) && order[1] < order[2] && order[0] < order[3],
    r.stdout
  );
  check(
    'today leaves out finished and far-off tasks',
    !r.stdout.includes('끝난 업무') && !r.stdout.includes('먼 미래 업무')
  );
}
{
  const r = await cli(['list', '--status', 'all', '--json']);
  const list = JSON.parse(r.stdout);
  check(
    'list --status all --json returns every task with a priority label',
    list.length === 6 && list.every((t) => t.priorityLabel)
  );
}
{
  const r = await cli(['list', '--project', 'VAMS']);
  check(
    'list --project filters by project',
    r.stdout.includes('지연된 업무') && !r.stdout.includes('오늘 마감')
  );
}
{
  const r = await cli(['today'], { home: makeHome(false) });
  check('without a key: exit 3 and tells how to connect', r.code === 3 && /wb login/.test(r.stderr));
}
{
  const supa = fakeSupabase({
    readError: { status: 400, body: { code: '28000', message: 'invalid agent token' } }
  });
  const r = await cli(['status'], { supa });
  check('a revoked key gives a clear message', r.code === 3 && /끊긴 키/.test(r.stderr));
}
{
  const r = await cli(['week', '--json']);
  const w = JSON.parse(r.stdout);
  check(
    'week covers Monday to Sunday',
    w.from === '2026-12-14' && w.to === '2026-12-20' && w.meetings.length === 1
  );
}
{
  const r = await cli(['projects']);
  check(
    'projects shows counts and the latest next step',
    /VAMS {2}· 진행 1 \/ 완료 0 {2}· 상태 주의 {2}· 다음: \[12\.16\] 재발급/.test(r.stdout),
    r.stdout
  );
}

// --- writing ---
{
  const home = makeHome();
  writeFileSync(
    join(home, 'tasks.json'),
    JSON.stringify([
      { name: 'VAMS 회신', project: 'VAMS', due: 'tomorrow', time: '9:30', channel: '메일', impact: 3 },
      { name: '도면 검토', dueDate: '2026-12-22' },
      { name: '채용 공고', status: '대기' }
    ])
  );
  const r = await cli(['add', '--json', 'tasks.json'], { home });
  const submit = r.calls.find((c) => c.name === 'work_board_agent_submit');
  check(
    'add --json sends all tasks in one call',
    r.code === 0 && submit && submit.body.p_items.length === 3,
    r.stderr
  );
  check(
    'add turns relative dates and loose times into exact values',
    submit?.body.p_items[0].payload.dueDate === '2026-12-19' &&
      submit?.body.p_items[0].payload.dueTime === '09:30'
  );
  check(
    'add marks items as create_task',
    submit?.body.p_items.every((i) => i.kind === 'create_task')
  );
}
{
  const r = await cli(['add', '--name', '잘못된 날짜', '--due', '2026-13-40']);
  check(
    'an invalid date stops before anything is sent',
    r.code === 1 && /날짜/.test(r.stderr) && !r.calls.length
  );
}
{
  const r = await cli(['add', '--name', '채널 오류', '--channel', '카톡']);
  check('an unknown channel is rejected with the allowed list', r.code === 1 && /웍스, 메일/.test(r.stderr));
}
{
  const r = await cli(['done', 't_today', '--outcome', '제출 완료']);
  const submit = r.calls.find((c) => c.name === 'work_board_agent_submit');
  check(
    'done sends a complete_task suggestion for that task',
    r.code === 0 &&
      submit.body.p_items[0].kind === 'complete_task' &&
      submit.body.p_items[0].payload.taskId === 't_today'
  );
  check('done says the change waits for 반영', /반영/.test(r.stdout));
}
{
  const r = await cli(['done', 'no_such_task']);
  check(
    'done with an unknown task id: error, nothing sent',
    r.code === 1 && !r.calls.some((c) => c.name === 'work_board_agent_submit')
  );
}
{
  const r = await cli(['update', 't_soon', '--status', '진행중', '--due', '+5']);
  const item = r.calls.find((c) => c.name === 'work_board_agent_submit')?.body.p_items[0];
  check(
    'update sends only the changed fields',
    item?.kind === 'update_task' &&
      item.payload.changes.status === '진행중' &&
      item.payload.changes.dueDate === '2026-12-23' &&
      !('name' in item.payload.changes)
  );
}
{
  const r = await cli(['delete', 't_far']);
  check('delete needs a reason', r.code === 1 && /이유/.test(r.stderr));
}
{
  const r = await cli(['note', 'VAMS']);
  check(
    'note without content is refused',
    r.code === 1 && !r.calls.some((c) => c.name === 'work_board_agent_submit')
  );
  const ok = await cli(['note', 'VAMS', '--progress', '보완 2건 회신', '--state', '주의']);
  const item = ok.calls.find((c) => c.name === 'work_board_agent_submit')?.body.p_items[0];
  check(
    'note sends an add_note suggestion',
    item?.kind === 'add_note' && item.payload.project === 'VAMS' && item.payload.status === '주의'
  );
}
{
  const home = makeHome();
  const meeting = {
    title: 'VAMS 인허가 회의',
    project: 'VAMS',
    summary: ['보완 3건 중 2건 회신'],
    decisions: '시험성적서 재발급',
    actionItems: [
      { name: '재발급 요청', owner: '정진욱', due: '+2', mine: false },
      { text: '교수님 보고', due: 'today' }
    ]
  };
  const r = await cli(['meeting', '--json', '-'], { home, stdin: JSON.stringify(meeting) });
  const item = r.calls.find((c) => c.name === 'work_board_agent_submit')?.body.p_items[0];
  check(
    'meeting sends create_meeting with today as the default date',
    item?.kind === 'create_meeting' && item.payload.date === '2026-12-18'
  );
  check(
    'meeting normalizes decisions and action items',
    item?.payload.decisions[0] === '시험성적서 재발급' &&
      item.payload.actionItems[1].name === '교수님 보고' &&
      item.payload.actionItems[0].mine === false
  );
  check('meeting reports how many of my action items become tasks', /내 액션아이템 1건/.test(r.stdout));
}
{
  const supa = fakeSupabase({
    submitError: { status: 400, body: { code: '54000', message: 'too many open inbox items' } }
  });
  const r = await cli(['add', '--name', 'x'], { supa });
  check('server-side limits are shown, not hidden', r.code === 1 && /too many/.test(r.stderr));
}
{
  let message = '';
  try {
    normalizeItem('create_task', { name: 'a'.repeat(100), description: 'x'.repeat(4000) }, NOW);
    normalizeItem(
      'create_meeting',
      { title: 't', summary: Array(12).fill('가'.repeat(600)), decisions: Array(40).fill('나'.repeat(600)) },
      NOW
    );
  } catch (error) {
    message = error.message;
  }
  check('oversized items are refused before sending', /너무 깁니다/.test(message));
}
check(
  'priority labels match the app rules',
  priorityLabel({ status: '미진행', dueDate: '2026-12-18', impact: 1, urgency: 1, linkage: 1 }, NOW) ===
    'Critical' && priorityLabel({ status: '미진행', impact: 1, urgency: 1, linkage: 1 }, NOW) === 'Later'
);

// --- serve ---
function get(port, path) {
  return new Promise((resolveGet, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolveGet({ status: res.statusCode, body, type: res.headers['content-type'] }));
    });
    req.on('error', reject);
    req.end();
  });
}
{
  const dir = mkdtempSync(join(tmpdir(), 'wb-site-'));
  writeFileSync(
    join(dir, 'index.html'),
    `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self'; object-src 'none'; upgrade-insecure-requests" /><title>WB</title>`
  );
  writeFileSync(join(tmpdir(), 'wb-secret.txt'), 'secret');
  const server = startServer({ port: 0, dir });
  await new Promise((r) => server.once('listening', r));
  const { port, address } = server.address();
  const home = await get(port, '/');
  const escape = await get(port, '/../wb-secret.txt');
  const encoded = await get(port, '/%2e%2e/wb-secret.txt');
  server.close();
  check('serve listens on 127.0.0.1 only', address === '127.0.0.1');
  check(
    'serve --dir returns index.html for /',
    home.status === 200 && home.body.includes('<title>WB</title>') && home.type.startsWith('text/html')
  );
  check(
    'serve drops upgrade-insecure-requests so http://localhost keeps working',
    !home.body.includes('upgrade-insecure-requests') && home.body.includes("object-src 'none'")
  );
  check(
    'serve blocks paths outside the folder',
    escape.status !== 200 && encoded.status !== 200 && !encoded.body.includes('secret')
  );
}
{
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'text/javascript']]),
      arrayBuffer: async () => Buffer.from('ok')
    };
  };
  const server = startServer({ port: 0, site: 'https://example.test/workboard/', fetchImpl });
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  const first = await get(port, '/app.js?v=1');
  await get(port, '/app.js?v=1');
  server.close();
  check(
    'serve relays the live site',
    first.status === 200 && fetched[0] === 'https://example.test/workboard/app.js?v=1'
  );
  check('serve caches repeated requests', fetched.length === 1);
}

console.log(`\n${total - failed}/${total} passed`);
process.exit(failed ? 1 : 0);
