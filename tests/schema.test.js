// Static checks for supabase-schema.sql. The SQL itself has to run in Supabase,
// so this guards the security rules that are easy to get wrong when editing it.
const fs = require('fs');
const path = require('path');

const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase-schema.sql'), 'utf8');
let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
}

const functions = [...sql.matchAll(/create or replace function public\.(\w+)\(([^)]*)\)[\s\S]*?\$\$;/gi)].map(
  (m) => ({
    name: m[1],
    body: m[0]
  })
);

const definers = functions.filter((f) => /security definer/i.test(f.body));
check(
  'every SECURITY DEFINER function pins search_path',
  definers.every((f) => /set search_path = public/i.test(f.body)),
  definers
    .filter((f) => !/set search_path = public/i.test(f.body))
    .map((f) => f.name)
    .join(', ')
);

const agentFns = functions.filter((f) => f.name.includes('agent'));
check('agent bridge functions exist', agentFns.length === 8, agentFns.map((f) => f.name).join(', '));
agentFns.forEach((f) => {
  check(
    `${f.name}: execute revoked from public`,
    new RegExp(`revoke all on function public\\.${f.name}\\(`, 'i').test(sql)
  );
});

const grantsFor = (name) =>
  [
    ...sql.matchAll(new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to ([\\w, ]+);`, 'gi'))
  ].map((m) => m[1].replace(/\s/g, ''));
check('key check helper is not callable from the API', grantsFor('work_board_agent_key').length === 0);
check(
  'agent read is callable with a key (anon)',
  grantsFor('work_board_agent_read').includes('anon,authenticated')
);
check(
  'agent submit is callable with a key (anon)',
  grantsFor('work_board_agent_submit').includes('anon,authenticated')
);
[
  'work_board_create_agent_token',
  'work_board_revoke_agent_token',
  'work_board_claim_agent_items',
  'work_board_begin_agent_item',
  'work_board_resolve_agent_item'
].forEach((name) => check(`${name} needs a login`, grantsFor(name).join() === 'authenticated'));

check(
  'keys are stored as SHA-256 hex only',
  /token_hash text primary key check \(token_hash ~ '\^\[0-9a-f\]\{64\}\$'\)/.test(sql)
);
check(
  'agent tables have RLS on',
  /alter table public\.work_board_agent_tokens enable row level security/.test(sql) &&
    /alter table public\.work_board_agent_inbox enable row level security/.test(sql)
);
check(
  'inbox cannot be written directly',
  !/grant[^;]*(insert|update)[^;]*on public\.work_board_agent_inbox/i.test(sql)
);
check(
  'inbox kinds are limited',
  /kind in \('create_task', 'update_task', 'complete_task', 'delete_task', 'add_note', 'create_meeting'\)/.test(
    sql
  )
);
check('inbox payload size is capped at 20000 bytes', /octet_length\(payload::text\) <= 20000/.test(sql));
check('submit accepts 1 to 50 items', /item_count < 1 or item_count > 50/.test(sql));
check('claim skips rows another device holds', /for update skip locked/.test(sql));

// Applying state: a device takes an item (applying) before it changes anything, records applied
// after the change worked, and puts it back to pending when the change failed.
const body = (name) => (functions.find((f) => f.name === name) || {}).body || '';
check(
  'inbox status allows applying, also for a table from an earlier run',
  /status in \('new', 'pending', 'applying', 'applied', 'dismissed'\)/.test(sql) &&
    /drop constraint if exists work_board_agent_inbox_status_check/.test(sql)
);
check(
  'claim marks new tasks and meetings applying',
  /then 'applying' else 'pending' end/.test(body('work_board_claim_agent_items'))
);
check(
  'begin takes new or pending items, or one left applying for 5 minutes',
  /i\.status in \('new', 'pending'\)/.test(body('work_board_begin_agent_item')) &&
    /interval '5 minutes'/.test(body('work_board_begin_agent_item'))
);
check(
  'resolve puts an item back to pending only from applying',
  /p_status = 'pending' and i\.status = 'applying'/.test(body('work_board_resolve_agent_item'))
);
check(
  'submit and key creation hold a per-account lock before counting',
  /pg_advisory_xact_lock\(hashtextextended\('work_board_agent_inbox:'/.test(
    body('work_board_agent_submit')
  ) &&
    /pg_advisory_xact_lock\(hashtextextended\('work_board_agent_tokens:'/.test(
      body('work_board_create_agent_token')
    )
);
check(
  'submit limits items per account per hour',
  /interval '1 hour'/.test(body('work_board_agent_submit')) &&
    /recent_count \+ item_count > 500/.test(body('work_board_agent_submit'))
);
check(
  'open items include applying',
  /x\.status in \('new', 'pending', 'applying'\)/.test(body('work_board_agent_submit'))
);

console.log(`\n${failed ? `${failed} failed` : 'all passed'}`);
process.exit(failed ? 1 : 0);
