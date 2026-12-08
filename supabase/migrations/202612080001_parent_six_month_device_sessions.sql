begin;

-- Migration: 202612080001_parent_six_month_device_sessions.sql
-- Durable 185-day (> 6 calendar months) sliding device sessions for Parent PWA
-- with bounded auth.sessions tracking, 6-hour write throttling, LRU device cap,
-- and immediate revocation on logout or lost-phone personal recovery QR.

create table public.parent_device_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  last_auth_session_id uuid,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '185 days'),
  revoked_at timestamptz
);

create index parent_device_sessions_active_user_idx
  on public.parent_device_sessions(user_id, last_seen_at asc, created_at asc)
  where revoked_at is null;

create index parent_device_sessions_expires_idx
  on public.parent_device_sessions(expires_at);

alter table public.parent_device_sessions enable row level security;
revoke all on public.parent_device_sessions from public, anon, authenticated;
grant all on public.parent_device_sessions to service_role;

create or replace function public.issue_parent_device_session(
  p_user_id uuid,
  p_token_hash text,
  p_auth_session_id uuid default null
)
returns timestamptz
language plpgsql
security definer
set search_path = pg_catalog, public as $$
declare
  v_expiry timestamptz;
  v_evict record;
begin
  if p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Hash sesi perangkat tidak valid' using errcode = '22023';
  end if;

  perform 1
  from auth.users a
  join public.users u on u.id = a.id
  where a.id = p_user_id
    and a.email_confirmed_at is not null
    and coalesce(a.raw_app_meta_data->>'portal_access', 'false') <> 'true'
    and (to_jsonb(a)->>'deleted_at') is null
    and ((to_jsonb(a)->>'banned_until') is null or (to_jsonb(a)->>'banned_until')::timestamptz <= now())
    and not exists (select 1 from public.qr_access_tokens q where q.auth_user_id = a.id)
    and u.is_active
    and u.deleted_at is null
  for update of u;

  if not found then
    raise exception 'Akun wali tidak aktif atau tidak valid' using errcode = '42501';
  end if;

  -- Opportunistic cleanup of expired or long-revoked rows and their linked auth.sessions
  delete from auth.sessions s
  using public.parent_device_sessions d
  where d.last_auth_session_id = s.id
    and d.user_id = s.user_id
    and (d.expires_at <= now() or d.revoked_at < now() - interval '30 days')
    and (d.user_id = p_user_id or d.expires_at <= now() - interval '7 days');

  delete from public.parent_device_sessions
  where (user_id = p_user_id and (expires_at <= now() or revoked_at < now() - interval '30 days'))
     or expires_at <= now() - interval '7 days';

  -- Enforce max 10 active devices per guardian using LRU eviction (keep 9 newest + 1 new = 10)
  for v_evict in
    select id, user_id, last_auth_session_id
    from public.parent_device_sessions
    where user_id = p_user_id
      and revoked_at is null
      and expires_at > now()
    order by last_seen_at desc, created_at desc
    offset 9
  loop
    if v_evict.last_auth_session_id is not null then
      insert into public.parent_revoked_sessions(session_id, user_id)
      values (v_evict.last_auth_session_id, v_evict.user_id)
      on conflict do nothing;

      delete from auth.sessions
      where id = v_evict.last_auth_session_id and user_id = v_evict.user_id;
    end if;

    update public.parent_device_sessions
    set revoked_at = now(),
        last_auth_session_id = null
    where id = v_evict.id;
  end loop;

  insert into public.parent_device_sessions(
    user_id,
    token_hash,
    last_auth_session_id,
    expires_at
  )
  values (
    p_user_id,
    p_token_hash,
    p_auth_session_id,
    now() + interval '185 days'
  )
  returning expires_at into v_expiry;

  return v_expiry;
end $$;

revoke all on function public.issue_parent_device_session(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.issue_parent_device_session(uuid, text, uuid) to service_role;

create or replace function public.verify_and_touch_parent_device_session(
  p_token_hash text,
  p_new_auth_session_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public as $$
declare
  d public.parent_device_sessions;
begin
  if p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$' then
    return null;
  end if;

  select s.* into d
  from public.parent_device_sessions s
  join auth.users a on a.id = s.user_id
  join public.users u on u.id = a.id
  where s.token_hash = p_token_hash
    and s.revoked_at is null
    and s.expires_at > now()
    and a.email_confirmed_at is not null
    and coalesce(a.raw_app_meta_data->>'portal_access', 'false') <> 'true'
    and (to_jsonb(a)->>'deleted_at') is null
    and ((to_jsonb(a)->>'banned_until') is null or (to_jsonb(a)->>'banned_until')::timestamptz <= now())
    and not exists (select 1 from public.qr_access_tokens q where q.auth_user_id = a.id)
    and u.is_active
    and u.deleted_at is null;

  if not found then
    return null;
  end if;

  if p_new_auth_session_id is not null
     and d.last_auth_session_id is not null
     and d.last_auth_session_id <> p_new_auth_session_id then
    delete from auth.sessions
    where id = d.last_auth_session_id and user_id = d.user_id;
  end if;

  if (p_new_auth_session_id is not null and d.last_auth_session_id is distinct from p_new_auth_session_id)
     or d.last_seen_at < now() - interval '6 hours' then
    update public.parent_device_sessions
    set last_seen_at = now(),
        expires_at = greatest(expires_at, now() + interval '185 days'),
        last_auth_session_id = coalesce(p_new_auth_session_id, last_auth_session_id)
    where id = d.id;
  end if;

  return d.user_id;
end $$;

revoke all on function public.verify_and_touch_parent_device_session(text, uuid) from public, anon, authenticated;
grant execute on function public.verify_and_touch_parent_device_session(text, uuid) to service_role;

create or replace function public.revoke_parent_device_session(p_token_hash text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public as $$
declare
  d public.parent_device_sessions;
begin
  if p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$' then
    return;
  end if;

  select * into d
  from public.parent_device_sessions
  where token_hash = p_token_hash
    and revoked_at is null
  for update;

  if not found then
    return;
  end if;

  if d.last_auth_session_id is not null then
    insert into public.parent_revoked_sessions(session_id, user_id)
    values (d.last_auth_session_id, d.user_id)
    on conflict do nothing;

    delete from auth.sessions
    where id = d.last_auth_session_id and user_id = d.user_id;
  end if;

  update public.parent_device_sessions
  set revoked_at = now(),
      last_auth_session_id = null
  where id = d.id;
end $$;

revoke all on function public.revoke_parent_device_session(text) from public, anon, authenticated;
grant execute on function public.revoke_parent_device_session(text) to service_role;

create or replace function public.consume_parent_recovery(p_hash text)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public as $$
declare
  t public.parent_recovery_tokens;
begin
  select r.* into t
  from public.parent_recovery_tokens r
  join public.users u on u.id = r.user_id
  join public.schools sc on sc.id = r.school_id
  where r.token_hash = p_hash
    and r.used_at is null
    and r.revoked_at is null
    and r.expires_at > now()
    and u.is_active
    and u.deleted_at is null
    and sc.is_active
    and sc.status = 'ACTIVE'
    and sc.deleted_at is null
    and exists (
      select 1
      from public.parent_student_links l
      join public.students s on s.id = l.student_id and s.school_id = l.school_id
      where l.parent_user_id = r.user_id
        and l.school_id = r.school_id
        and l.status = 'ACTIVE'
        and l.verified_at is not null
        and s.is_active
        and s.deleted_at is null
    )
  for update of r;

  if not found then
    return null;
  end if;

  update public.parent_recovery_tokens
  set used_at = now()
  where id = t.id;

  -- Deny old access JWTs and revoke all 6-month device leases on previous/lost phones immediately
  insert into public.parent_revoked_sessions(session_id, user_id)
  select id, user_id from auth.sessions where user_id = t.user_id
  on conflict do nothing;

  insert into public.parent_revoked_sessions(session_id, user_id)
  select last_auth_session_id, user_id
  from public.parent_device_sessions
  where user_id = t.user_id
    and revoked_at is null
    and last_auth_session_id is not null
  on conflict do nothing;

  update public.parent_device_sessions
  set revoked_at = now(),
      last_auth_session_id = null
  where user_id = t.user_id
    and revoked_at is null;

  delete from auth.sessions
  where user_id = t.user_id;

  insert into public.audit_logs(school_id, actor_user_id, action, resource_type, resource_id)
  values (t.school_id, t.user_id, 'parent.recovery.used', 'parent', t.user_id);

  return t.user_id;
end $$;

revoke all on function public.consume_parent_recovery(text) from public, anon, authenticated;
grant execute on function public.consume_parent_recovery(text) to service_role;

notify pgrst, 'reload schema';

commit;
