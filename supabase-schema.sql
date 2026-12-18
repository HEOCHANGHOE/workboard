-- Work Board Supabase schema
-- Run this in Supabase SQL Editor after creating the project.
--
-- Security model:
-- - Google Auth proves identity.
-- - work_board_user_profiles stores approval state and role.
-- - Row Level Security blocks cloud snapshots unless the signed-in user is approved.
-- - gobonk07@gmail.com is a bootstrap admin account and is auto-approved on login.
-- - Admin actions go through SECURITY DEFINER RPC functions with fixed search_path.

create table if not exists public.work_board_user_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  display_name text,
  role text not null default 'member' check (role in ('owner', 'admin', 'member')),
  status text not null default 'pending' check (status in ('pending', 'approved', 'blocked')),
  requested_at timestamptz not null default now(),
  approved_at timestamptz,
  approved_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create unique index if not exists work_board_user_profiles_email_key
on public.work_board_user_profiles (lower(email));

create table if not exists public.work_board_snapshots (
  user_id uuid primary key references auth.users(id) on delete cascade,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.work_board_user_profiles enable row level security;
alter table public.work_board_snapshots enable row level security;

create or replace function public.set_work_board_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists set_work_board_user_profiles_updated_at on public.work_board_user_profiles;
create trigger set_work_board_user_profiles_updated_at
before update on public.work_board_user_profiles
for each row
execute function public.set_work_board_updated_at();

drop trigger if exists set_work_board_updated_at on public.work_board_snapshots;
create trigger set_work_board_updated_at
before insert or update on public.work_board_snapshots
for each row
execute function public.set_work_board_updated_at();

create or replace function public.work_board_is_approved(check_user_id uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.work_board_user_profiles p
    where p.user_id = check_user_id
      and p.status = 'approved'
      and p.role in ('owner', 'admin', 'member')
  );
$$;

create or replace function public.work_board_is_admin(check_user_id uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.work_board_user_profiles p
    where p.user_id = check_user_id
      and p.status = 'approved'
      and p.role in ('owner', 'admin')
  );
$$;

create or replace function public.work_board_is_owner(check_user_id uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.work_board_user_profiles p
    where p.user_id = check_user_id
      and p.status = 'approved'
      and p.role = 'owner'
  );
$$;

create or replace function public.work_board_register_current_user()
returns public.work_board_user_profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  current_user_id uuid := auth.uid();
  claims jsonb := auth.jwt();
  current_email text := lower(nullif(coalesce(claims ->> 'email', ''), ''));
  current_name text := nullif(coalesce(claims ->> 'name', claims ->> 'full_name', ''), '');
  bootstrap_admin_emails constant text[] := array['gobonk07@gmail.com'];
  has_existing_snapshot boolean := false;
  has_owner boolean := false;
  default_status text := 'pending';
  default_role text := 'member';
  result public.work_board_user_profiles;
begin
  if current_user_id is null then
    raise exception 'Authentication is required.';
  end if;

  if current_email is null then
    raise exception 'Google account email is required.';
  end if;

  select exists (
    select 1
    from public.work_board_snapshots s
    where s.user_id = current_user_id
  ) into has_existing_snapshot;

  select exists (
    select 1
    from public.work_board_user_profiles p
    where p.status = 'approved'
      and p.role = 'owner'
  ) into has_owner;

  -- Migration safety: existing cloud users keep access after this schema is applied.
  -- The first existing cloud user who signs in becomes owner; later existing users become members.
  if has_existing_snapshot then
    default_status := 'approved';
    default_role := case when has_owner then 'member' else 'owner' end;
  end if;

  if current_email = any (bootstrap_admin_emails) then
    default_status := 'approved';
    default_role := 'admin';
  end if;

  insert into public.work_board_user_profiles (
    user_id,
    email,
    display_name,
    role,
    status,
    requested_at,
    approved_at,
    approved_by
  )
  values (
    current_user_id,
    current_email,
    coalesce(current_name, split_part(current_email, '@', 1)),
    default_role,
    default_status,
    now(),
    case when default_status = 'approved' then now() else null end,
    case when default_status = 'approved' then current_user_id else null end
  )
  on conflict (user_id) do update
  set
    email = excluded.email,
    display_name = coalesce(nullif(public.work_board_user_profiles.display_name, ''), excluded.display_name),
    status = case
      when excluded.email = any (bootstrap_admin_emails) then 'approved'
      when public.work_board_user_profiles.status = 'pending' and has_existing_snapshot then 'approved'
      else public.work_board_user_profiles.status
    end,
    role = case
      when excluded.email = any (bootstrap_admin_emails)
        and public.work_board_user_profiles.role <> 'owner' then 'admin'
      when public.work_board_user_profiles.role = 'member'
        and has_existing_snapshot
        and not has_owner then 'owner'
      else public.work_board_user_profiles.role
    end,
    approved_at = case
      when public.work_board_user_profiles.status = 'pending' and has_existing_snapshot then now()
      else public.work_board_user_profiles.approved_at
    end,
    approved_by = case
      when public.work_board_user_profiles.status = 'pending' and has_existing_snapshot then current_user_id
      else public.work_board_user_profiles.approved_by
    end
  returning * into result;

  return result;
end;
$$;

create or replace function public.work_board_set_user_access(
  target_user_id uuid,
  next_status text,
  next_role text default null
)
returns public.work_board_user_profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  actor_id uuid := auth.uid();
  actor_is_owner boolean := false;
  actor_is_admin boolean := false;
  current_profile public.work_board_user_profiles;
  final_role text;
  approved_owner_count integer := 0;
  result public.work_board_user_profiles;
begin
  if actor_id is null then
    raise exception 'Authentication is required.';
  end if;

  actor_is_owner := public.work_board_is_owner(actor_id);
  actor_is_admin := public.work_board_is_admin(actor_id);

  if not actor_is_admin then
    raise exception 'Admin access is required.';
  end if;

  if next_status not in ('pending', 'approved', 'blocked') then
    raise exception 'Invalid status.';
  end if;

  select *
  into current_profile
  from public.work_board_user_profiles
  where user_id = target_user_id;

  if not found then
    raise exception 'User profile was not found.';
  end if;

  final_role := coalesce(next_role, current_profile.role);
  if final_role not in ('owner', 'admin', 'member') then
    raise exception 'Invalid role.';
  end if;

  if not actor_is_owner and (current_profile.role = 'owner' or final_role = 'owner') then
    raise exception 'Only owners can manage owner access.';
  end if;

  if target_user_id = actor_id and (next_status <> 'approved' or final_role <> current_profile.role) then
    raise exception 'You cannot change your own active access.';
  end if;

  if current_profile.role = 'owner' and (next_status <> 'approved' or final_role <> 'owner') then
    select count(*)
    into approved_owner_count
    from public.work_board_user_profiles
    where status = 'approved'
      and role = 'owner';

    if approved_owner_count <= 1 then
      raise exception 'At least one approved owner is required.';
    end if;
  end if;

  update public.work_board_user_profiles
  set
    status = next_status,
    role = final_role,
    approved_at = case when next_status = 'approved' then coalesce(approved_at, now()) else null end,
    approved_by = case when next_status = 'approved' then actor_id else null end
  where user_id = target_user_id
  returning * into result;

  return result;
end;
$$;

revoke all on function public.work_board_is_approved(uuid) from public;
revoke all on function public.work_board_is_admin(uuid) from public;
revoke all on function public.work_board_is_owner(uuid) from public;
revoke all on function public.work_board_register_current_user() from public;
revoke all on function public.work_board_set_user_access(uuid, text, text) from public;

grant execute on function public.work_board_is_approved(uuid) to authenticated;
grant execute on function public.work_board_is_admin(uuid) to authenticated;
grant execute on function public.work_board_is_owner(uuid) to authenticated;
grant execute on function public.work_board_register_current_user() to authenticated;
grant execute on function public.work_board_set_user_access(uuid, text, text) to authenticated;

drop policy if exists "Users can read their own Work Board profile" on public.work_board_user_profiles;
create policy "Users can read their own Work Board profile"
on public.work_board_user_profiles
for select
to authenticated
using (auth.uid() = user_id);

drop policy if exists "Admins can read Work Board profiles" on public.work_board_user_profiles;
create policy "Admins can read Work Board profiles"
on public.work_board_user_profiles
for select
to authenticated
using (public.work_board_is_admin(auth.uid()));

drop policy if exists "Users can read their Work Board snapshot" on public.work_board_snapshots;
drop policy if exists "Users can insert their Work Board snapshot" on public.work_board_snapshots;
drop policy if exists "Users can update their Work Board snapshot" on public.work_board_snapshots;

drop policy if exists "Approved users can read their Work Board snapshot" on public.work_board_snapshots;
create policy "Approved users can read their Work Board snapshot"
on public.work_board_snapshots
for select
to authenticated
using (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

drop policy if exists "Approved users can insert their Work Board snapshot" on public.work_board_snapshots;
create policy "Approved users can insert their Work Board snapshot"
on public.work_board_snapshots
for insert
to authenticated
with check (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

drop policy if exists "Approved users can update their Work Board snapshot" on public.work_board_snapshots;
create policy "Approved users can update their Work Board snapshot"
on public.work_board_snapshots
for update
to authenticated
using (auth.uid() = user_id and public.work_board_is_approved(auth.uid()))
with check (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

-- ============================================================
-- Meeting original texts (v2.7.0)
-- Minutes (summary, decisions, action items) live in the snapshot.
-- The full transcript is large, so it is stored here, one row per meeting.
-- Safe to run more than once.
-- ============================================================
create table if not exists public.work_board_meeting_texts (
  user_id uuid not null references auth.users(id) on delete cascade,
  meeting_id text not null check (char_length(meeting_id) between 1 and 80),
  raw_text text not null check (char_length(raw_text) <= 200000),
  updated_at timestamptz not null default now(),
  primary key (user_id, meeting_id)
);

alter table public.work_board_meeting_texts enable row level security;

drop policy if exists "Approved users can read their meeting texts" on public.work_board_meeting_texts;
create policy "Approved users can read their meeting texts"
on public.work_board_meeting_texts
for select
to authenticated
using (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

drop policy if exists "Approved users can insert their meeting texts" on public.work_board_meeting_texts;
create policy "Approved users can insert their meeting texts"
on public.work_board_meeting_texts
for insert
to authenticated
with check (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

drop policy if exists "Approved users can update their meeting texts" on public.work_board_meeting_texts;
create policy "Approved users can update their meeting texts"
on public.work_board_meeting_texts
for update
to authenticated
using (auth.uid() = user_id and public.work_board_is_approved(auth.uid()))
with check (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

drop policy if exists "Approved users can delete their meeting texts" on public.work_board_meeting_texts;
create policy "Approved users can delete their meeting texts"
on public.work_board_meeting_texts
for delete
to authenticated
using (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

grant select, insert, update, delete on public.work_board_meeting_texts to authenticated;

-- ============================================================
-- GitHub report feed (v2.8.0)
-- One row per user: the "Github 관리" tab's feed (repo status, daily run log,
-- report summaries) built by tools/github-feed-export.py from the report folder.
-- Kept out of the snapshot because it is large and is replaced as a whole.
-- Safe to run more than once.
-- ============================================================
create table if not exists public.work_board_github_feed (
  user_id uuid primary key references auth.users(id) on delete cascade,
  feed jsonb not null check (octet_length(feed::text) <= 4000000),
  generated_at timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.work_board_github_feed enable row level security;

drop policy if exists "Approved users can read their GitHub feed" on public.work_board_github_feed;
create policy "Approved users can read their GitHub feed"
on public.work_board_github_feed
for select
to authenticated
using (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

drop policy if exists "Approved users can insert their GitHub feed" on public.work_board_github_feed;
create policy "Approved users can insert their GitHub feed"
on public.work_board_github_feed
for insert
to authenticated
with check (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

drop policy if exists "Approved users can update their GitHub feed" on public.work_board_github_feed;
create policy "Approved users can update their GitHub feed"
on public.work_board_github_feed
for update
to authenticated
using (auth.uid() = user_id and public.work_board_is_approved(auth.uid()))
with check (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

drop policy if exists "Approved users can delete their GitHub feed" on public.work_board_github_feed;
create policy "Approved users can delete their GitHub feed"
on public.work_board_github_feed
for delete
to authenticated
using (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

grant select, insert, update, delete on public.work_board_github_feed to authenticated;

-- ------------------------------------------------------------
-- Unattended upload of the GitHub feed (tools/github-feed-sync.py).
-- A feed token can only replace its owner's row in work_board_github_feed.
-- Only the token's SHA-256 hash is stored. Create one in the SQL Editor:
--   insert into public.work_board_feed_tokens (token_hash, user_id, label)
--   select '<sha256 hex of the token>', id, 'report PC' from auth.users where email = '<your login email>'
--   returning user_id;
-- ------------------------------------------------------------
create table if not exists public.work_board_feed_tokens (
  token_hash text primary key check (token_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid not null references auth.users(id) on delete cascade,
  label text,
  created_at timestamptz not null default now()
);

alter table public.work_board_feed_tokens enable row level security;
revoke all on public.work_board_feed_tokens from anon, authenticated;

create or replace function public.work_board_ingest_github_feed(p_token text, p_feed jsonb)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  target uuid;
  stored timestamptz := now();
begin
  if p_token is null or length(p_token) < 32 then
    raise exception 'invalid feed token' using errcode = '28000';
  end if;
  select t.user_id into target
  from public.work_board_feed_tokens t
  where t.token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  if target is null or not public.work_board_is_approved(target) then
    raise exception 'invalid feed token' using errcode = '28000';
  end if;
  if p_feed is null or p_feed->>'type' is distinct from 'workboard-github-feed' then
    raise exception 'invalid feed' using errcode = '22023';
  end if;
  insert into public.work_board_github_feed (user_id, feed, generated_at, updated_at)
  values (target, p_feed, nullif(p_feed->>'generatedAt', '')::timestamptz, stored)
  on conflict (user_id) do update
    set feed = excluded.feed, generated_at = excluded.generated_at, updated_at = excluded.updated_at;
  return stored;
end;
$$;

revoke all on function public.work_board_ingest_github_feed(text, jsonb) from public;
grant execute on function public.work_board_ingest_github_feed(text, jsonb) to anon, authenticated;

-- ============================================================
-- Agent bridge (v2.9.0)
-- Lets a coding agent (Claude Code or Codex running in Ovis) read Work Board
-- data and leave items in an inbox, using a personal connection key.
-- The app takes items from the inbox and applies them through its normal
-- task functions, so change history keeps working:
--   create_task, create_meeting       -> applied right away (with undo)
--   update_task, complete_task,
--   delete_task, add_note             -> shown as suggestions; applied only
--                                        after the user presses "반영"
-- Status: new -> pending (waiting for 반영) or applying (a device is applying it)
--         -> applied / dismissed. A device marks an item applying before it changes
--         anything, and applied only after the change worked; on failure it puts the
--         item back to pending. An applying item left for 5 minutes (closed tab,
--         lost connection) can be taken again.
-- Only the SHA-256 hash of a key is stored. Keys are made in the app
-- (관리 > Ovis 연결). Safe to run more than once.
-- ============================================================
create table if not exists public.work_board_agent_tokens (
  token_hash text primary key check (token_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid not null references auth.users(id) on delete cascade,
  label text check (label is null or char_length(label) <= 60),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create index if not exists work_board_agent_tokens_user_idx
on public.work_board_agent_tokens (user_id);

alter table public.work_board_agent_tokens enable row level security;
revoke all on public.work_board_agent_tokens from anon, authenticated;
grant select on public.work_board_agent_tokens to authenticated;

drop policy if exists "Users can read their agent keys" on public.work_board_agent_tokens;
create policy "Users can read their agent keys"
on public.work_board_agent_tokens
for select
to authenticated
using (auth.uid() = user_id);

create table if not exists public.work_board_agent_inbox (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (
    kind in ('create_task', 'update_task', 'complete_task', 'delete_task', 'add_note', 'create_meeting')
  ),
  payload jsonb not null check (jsonb_typeof(payload) = 'object' and octet_length(payload::text) <= 20000),
  status text not null default 'new' check (status in ('new', 'pending', 'applying', 'applied', 'dismissed')),
  source text check (source is null or char_length(source) <= 60),
  note text check (note is null or char_length(note) <= 300),
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  resolved_at timestamptz
);

create index if not exists work_board_agent_inbox_user_status_idx
on public.work_board_agent_inbox (user_id, status, created_at);

create index if not exists work_board_agent_inbox_user_created_idx
on public.work_board_agent_inbox (user_id, created_at);

-- Keeps the status rule current when the table already exists from an earlier run.
alter table public.work_board_agent_inbox drop constraint if exists work_board_agent_inbox_status_check;
alter table public.work_board_agent_inbox add constraint work_board_agent_inbox_status_check
  check (status in ('new', 'pending', 'applying', 'applied', 'dismissed'));

alter table public.work_board_agent_inbox enable row level security;
revoke all on public.work_board_agent_inbox from anon, authenticated;
grant select, delete on public.work_board_agent_inbox to authenticated;

drop policy if exists "Approved users can read their agent inbox" on public.work_board_agent_inbox;
create policy "Approved users can read their agent inbox"
on public.work_board_agent_inbox
for select
to authenticated
using (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

drop policy if exists "Approved users can delete their agent inbox" on public.work_board_agent_inbox;
create policy "Approved users can delete their agent inbox"
on public.work_board_agent_inbox
for delete
to authenticated
using (auth.uid() = user_id and public.work_board_is_approved(auth.uid()));

-- Internal: checks a key and returns its row. Not callable from the API.
create or replace function public.work_board_agent_key(p_token text)
returns public.work_board_agent_tokens
language plpgsql
security definer
set search_path = public
as $$
declare
  found_key public.work_board_agent_tokens;
begin
  if p_token is null or length(p_token) < 32 or length(p_token) > 200 then
    raise exception 'invalid agent token' using errcode = '28000';
  end if;
  update public.work_board_agent_tokens t
  set last_used_at = now()
  where t.token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
    and t.revoked_at is null
  returning t.* into found_key;
  if found_key.user_id is null or not public.work_board_is_approved(found_key.user_id) then
    raise exception 'invalid agent token' using errcode = '28000';
  end if;
  return found_key;
end;
$$;

revoke all on function public.work_board_agent_key(text) from public, anon, authenticated;

create or replace function public.work_board_agent_read(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  agent_key public.work_board_agent_tokens;
  snapshot_payload jsonb;
  snapshot_updated timestamptz;
  inbox_items jsonb;
begin
  agent_key := public.work_board_agent_key(p_token);
  select s.payload, s.updated_at into snapshot_payload, snapshot_updated
  from public.work_board_snapshots s
  where s.user_id = agent_key.user_id;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', i.id, 'kind', i.kind, 'status', i.status, 'payload', i.payload,
           'note', i.note, 'created_at', i.created_at, 'resolved_at', i.resolved_at
         ) order by i.created_at desc), '[]'::jsonb)
  into inbox_items
  from (
    select *
    from public.work_board_agent_inbox x
    where x.user_id = agent_key.user_id
      and (x.status in ('new', 'pending', 'applying') or x.resolved_at > now() - interval '3 days')
    order by x.created_at desc
    limit 50
  ) i;

  return jsonb_build_object(
    'updated_at', snapshot_updated,
    'data', jsonb_strip_nulls(jsonb_build_object(
      'tasks', snapshot_payload->'data'->'work_dashboard_tasks_v1',
      'meetings', snapshot_payload->'data'->'work_meetings_v1',
      'projectNotes', snapshot_payload->'data'->'work_project_notes_v1',
      'projectOps', snapshot_payload->'data'->'work_project_ops_v1',
      'projectOrder', snapshot_payload->'data'->'work_project_order_v1',
      'captureSettings', snapshot_payload->'data'->'work_capture_settings_v1',
      'weeklyReports', snapshot_payload->'data'->'work_weekly_history_v1',
      'monthlyReports', snapshot_payload->'data'->'work_monthly_history_v1'
    )),
    'inbox', inbox_items
  );
end;
$$;

revoke all on function public.work_board_agent_read(text) from public;
grant execute on function public.work_board_agent_read(text) to anon, authenticated;

create or replace function public.work_board_agent_submit(p_token text, p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  agent_key public.work_board_agent_tokens;
  item jsonb;
  item_count integer;
  open_count integer;
  recent_count integer;
  new_id uuid;
  new_ids uuid[] := '{}';
begin
  agent_key := public.work_board_agent_key(p_token);
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'items must be a JSON array' using errcode = '22023';
  end if;
  item_count := jsonb_array_length(p_items);
  if item_count < 1 or item_count > 50 then
    raise exception 'send between 1 and 50 items' using errcode = '22023';
  end if;
  -- One submit per account at a time, so two keys sending together cannot pass the limits below.
  perform pg_advisory_xact_lock(hashtextextended('work_board_agent_inbox:' || agent_key.user_id::text, 0));
  select count(*) into open_count
  from public.work_board_agent_inbox x
  where x.user_id = agent_key.user_id and x.status in ('new', 'pending', 'applying');
  if open_count + item_count > 300 then
    raise exception 'too many open inbox items; open Work Board to apply them first' using errcode = '54000';
  end if;
  select count(*) into recent_count
  from public.work_board_agent_inbox x
  where x.user_id = agent_key.user_id and x.created_at > now() - interval '1 hour';
  if recent_count + item_count > 500 then
    raise exception 'too many items in the last hour; try again later' using errcode = '54000';
  end if;

  for item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(item) is distinct from 'object' or jsonb_typeof(item->'payload') is distinct from 'object' then
      raise exception 'each item needs a kind and a payload object' using errcode = '22023';
    end if;
    if coalesce(item->>'kind', '') not in (
      'create_task', 'update_task', 'complete_task', 'delete_task', 'add_note', 'create_meeting'
    ) then
      raise exception 'unknown item kind: %', coalesce(item->>'kind', '') using errcode = '22023';
    end if;
    if octet_length((item->'payload')::text) > 20000 then
      raise exception 'item payload is larger than 20000 bytes' using errcode = '22023';
    end if;
    insert into public.work_board_agent_inbox (user_id, kind, payload, source)
    values (agent_key.user_id, item->>'kind', item->'payload', agent_key.label)
    returning id into new_id;
    new_ids := new_ids || new_id;
  end loop;

  delete from public.work_board_agent_inbox x
  where x.user_id = agent_key.user_id
    and x.status in ('applied', 'dismissed')
    and x.resolved_at < now() - interval '30 days';

  return jsonb_build_object('accepted', item_count, 'ids', to_jsonb(new_ids));
end;
$$;

revoke all on function public.work_board_agent_submit(text, jsonb) from public;
grant execute on function public.work_board_agent_submit(text, jsonb) to anon, authenticated;

create or replace function public.work_board_create_agent_token(p_token_hash text, p_label text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  active_count integer;
begin
  if auth.uid() is null or not public.work_board_is_approved(auth.uid()) then
    raise exception 'approved login required' using errcode = '42501';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid key hash' using errcode = '22023';
  end if;
  -- One key creation per account at a time, so the limit of 10 holds.
  perform pg_advisory_xact_lock(hashtextextended('work_board_agent_tokens:' || auth.uid()::text, 0));
  select count(*) into active_count
  from public.work_board_agent_tokens t
  where t.user_id = auth.uid() and t.revoked_at is null;
  if active_count >= 10 then
    raise exception 'too many connection keys; remove an old one first' using errcode = '54000';
  end if;
  insert into public.work_board_agent_tokens (token_hash, user_id, label)
  values (p_token_hash, auth.uid(), nullif(left(trim(coalesce(p_label, '')), 60), ''));
end;
$$;

revoke all on function public.work_board_create_agent_token(text, text) from public, anon;
grant execute on function public.work_board_create_agent_token(text, text) to authenticated;

create or replace function public.work_board_revoke_agent_token(p_token_hash text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  changed integer;
begin
  if auth.uid() is null then
    raise exception 'login required' using errcode = '42501';
  end if;
  update public.work_board_agent_tokens t
  set revoked_at = now()
  where t.user_id = auth.uid() and t.token_hash = p_token_hash and t.revoked_at is null;
  get diagnostics changed = row_count;
  return changed > 0;
end;
$$;

revoke all on function public.work_board_revoke_agent_token(text) from public, anon;
grant execute on function public.work_board_revoke_agent_token(text) to authenticated;

-- Hands new items to exactly one device: a second open device gets nothing.
-- New tasks and meetings are applied by that device right away, so they become applying;
-- the rest wait for 반영 as pending.
create or replace function public.work_board_claim_agent_items()
returns setof public.work_board_agent_inbox
language plpgsql
security definer
set search_path = public
as $$
declare
  claimed public.work_board_agent_inbox;
begin
  if auth.uid() is null or not public.work_board_is_approved(auth.uid()) then
    raise exception 'approved login required' using errcode = '42501';
  end if;
  for claimed in
    update public.work_board_agent_inbox i
    set status = case when i.kind in ('create_task', 'create_meeting') then 'applying' else 'pending' end,
        claimed_at = now()
    where i.id in (
      select x.id
      from public.work_board_agent_inbox x
      where x.user_id = auth.uid() and x.status = 'new'
      order by x.created_at
      limit 100
      for update skip locked
    )
    returning i.*
  loop
    return next claimed;
  end loop;
end;
$$;

revoke all on function public.work_board_claim_agent_items() from public, anon;
grant execute on function public.work_board_claim_agent_items() to authenticated;

-- Takes an item before applying it. Returns false when another device holds it or it is done.
create or replace function public.work_board_begin_agent_item(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  changed integer;
begin
  if auth.uid() is null or not public.work_board_is_approved(auth.uid()) then
    raise exception 'approved login required' using errcode = '42501';
  end if;
  update public.work_board_agent_inbox i
  set status = 'applying', claimed_at = now()
  where i.id = p_id
    and i.user_id = auth.uid()
    and (
      i.status in ('new', 'pending')
      or (i.status = 'applying' and (i.claimed_at is null or i.claimed_at < now() - interval '5 minutes'))
    );
  get diagnostics changed = row_count;
  return changed > 0;
end;
$$;

revoke all on function public.work_board_begin_agent_item(uuid) from public, anon;
grant execute on function public.work_board_begin_agent_item(uuid) to authenticated;

-- Marks an item applied or dismissed, or puts an item that failed to apply back to pending.
-- Returns false when another device already finished it.
create or replace function public.work_board_resolve_agent_item(p_id uuid, p_status text, p_note text default null)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  changed integer;
begin
  if auth.uid() is null or not public.work_board_is_approved(auth.uid()) then
    raise exception 'approved login required' using errcode = '42501';
  end if;
  if p_status is null or p_status not in ('applied', 'dismissed', 'pending') then
    raise exception 'status must be applied, dismissed or pending' using errcode = '22023';
  end if;
  update public.work_board_agent_inbox i
  set status = p_status,
      resolved_at = case when p_status = 'pending' then null else now() end,
      claimed_at = case when p_status = 'pending' then null else i.claimed_at end,
      note = left(p_note, 300)
  where i.id = p_id
    and i.user_id = auth.uid()
    and (
      (p_status = 'pending' and i.status = 'applying')
      or (p_status <> 'pending' and i.status in ('new', 'pending', 'applying'))
    );
  get diagnostics changed = row_count;
  return changed > 0;
end;
$$;

revoke all on function public.work_board_resolve_agent_item(uuid, text, text) from public, anon;
grant execute on function public.work_board_resolve_agent_item(uuid, text, text) to authenticated;
