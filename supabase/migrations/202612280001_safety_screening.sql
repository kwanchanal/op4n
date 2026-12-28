begin;

-- Malicious URL screening (Feature Inventory Order 47).
--   * safety_denylist: platform denylist by host; an entry also blocks every
--     subdomain. Managed by the founder with SQL in R1.
--   * safety_checks: append-only record of every screening verdict (verdict,
--     provider, policy version, time). Never threat details.
--   * create_guest_link_v3: creation v2 plus the creation verdict, in one
--     transaction. Production accepts only the real provider.
--   * safety_rescreen_due_v1 / record_safety_check_v1: the re-screen job.
--     Founder decision 2026-11-20: re-check each link once 24 hours after
--     creation and again after every new report; no full daily sweep (it
--     would exceed the provider's free quota).

create table public.safety_denylist (
  host text primary key check (
    char_length(host) <= 253 and
    host ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
  ),
  reason text not null check (char_length(reason) between 1 and 200),
  added_by text not null default current_user,
  added_at timestamptz not null default clock_timestamp()
);

create table public.safety_checks (
  id uuid primary key default gen_random_uuid(),
  link_id uuid not null references public.canonical_links(id) on delete restrict,
  environment text not null check (environment in ('local', 'staging', 'production')),
  check_trigger text not null check (check_trigger in ('creation', 'rescreen_24h', 'rescreen_report')),
  verdict text not null check (verdict in ('approved', 'blocked')),
  provider text not null check (provider in ('google-web-risk', 'platform-denylist', 'deterministic')),
  policy_version text not null check (policy_version ~ '^r1-safety-v[0-9]+$'),
  checked_at timestamptz not null default clock_timestamp(),
  constraint safety_checks_denylist_blocks_only check (provider <> 'platform-denylist' or verdict = 'blocked')
);

create index safety_checks_link_checked_idx on public.safety_checks (link_id, checked_at desc);

create or replace function public.guard_safety_check_append_only()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  raise exception 'safety checks are append-only' using errcode = '23000';
end;
$$;

create trigger safety_checks_append_only
before update or delete on public.safety_checks
for each row execute function public.guard_safety_check_append_only();

alter table public.safety_denylist enable row level security;
alter table public.safety_checks enable row level security;
revoke all on public.safety_denylist from anon, authenticated;
revoke all on public.safety_checks from anon, authenticated;

-- True when the host, or any parent domain of it, is denylisted.
create or replace function public.safety_denylist_match_v1(p_host text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1
    from public.safety_denylist d, (select lower(rtrim(coalesce(p_host, ''), '.')) as h) q
    where q.h = d.host or right(q.h, char_length(d.host) + 1) = '.' || d.host
  );
$$;

create or replace function public.create_guest_link_v3(
  p_environment text,
  p_operation text,
  p_key_hash text,
  p_payload_digest text,
  p_reservation_token text,
  p_candidate_code text,
  p_title text,
  p_full_destination_url text,
  p_safe_origin text,
  p_safe_path text,
  p_safe_display_path text,
  p_destination_fingerprint text,
  p_fingerprint_algorithm text,
  p_fingerprint_key_version text,
  p_summary_policy_version text,
  p_discovery_state text,
  p_discovery_policy_version text,
  p_canonical_base_url text,
  p_safety_provider text,
  p_safety_policy_version text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  result jsonb;
  v_link uuid;
begin
  -- An approved creation verdict can only come from a screening provider.
  if p_safety_provider is null or p_safety_provider not in ('google-web-risk', 'deterministic') or
     (p_environment = 'production' and p_safety_provider <> 'google-web-risk') or
     p_safety_policy_version is null or p_safety_policy_version !~ '^r1-safety-v[0-9]+$' then
    raise exception 'invalid safety verdict' using errcode = '22023';
  end if;

  result := public.create_guest_link_v2(
    p_environment, p_operation, p_key_hash, p_payload_digest, p_reservation_token,
    p_candidate_code, p_title, p_full_destination_url, p_safe_origin, p_safe_path,
    p_safe_display_path, p_destination_fingerprint, p_fingerprint_algorithm,
    p_fingerprint_key_version, p_summary_policy_version, p_discovery_state,
    p_discovery_policy_version, p_canonical_base_url
  );

  if result->>'kind' = 'created' then
    select cl.id into strict v_link
    from public.canonical_links cl
    join public.issued_codes ic on ic.id = cl.issued_code_id
    where ic.canonical_code = p_candidate_code;

    insert into public.safety_checks (link_id, environment, check_trigger, verdict, provider, policy_version)
    values (v_link, p_environment, 'creation', 'approved', p_safety_provider, p_safety_policy_version);
  end if;

  return result;
end;
$$;

-- Links due for re-screening, report-triggered first, then oldest first.
-- Bounded to links created or reported within the last 7 days so the job
-- never sweeps the whole table; returns the protected destination for the
-- server-side provider call only.
create or replace function public.safety_rescreen_due_v1(p_limit integer)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  with candidates as (
    select
      cl.id,
      ic.canonical_code,
      dv.full_destination_url,
      cl.created_at,
      (select max(sc.checked_at) from public.safety_checks sc where sc.link_id = cl.id) as last_checked,
      exists (
        select 1 from public.safety_checks sc
        where sc.link_id = cl.id and sc.check_trigger in ('rescreen_24h', 'rescreen_report')
      ) as rescreened,
      (select max(r.created_at) from public.reports r where r.link_id = cl.id) as last_report
    from public.canonical_links cl
    join public.issued_codes ic on ic.id = cl.issued_code_id
    join public.protected_destination_versions dv
      on dv.id = cl.current_destination_id and dv.link_id = cl.id and dv.superseded_at is null
    where cl.lifecycle_state = 'active'
      and cl.safety_state = 'approved'
      and not cl.synthetic
      and (
        cl.created_at > clock_timestamp() - interval '8 days' or
        exists (
          select 1 from public.reports r
          where r.link_id = cl.id and r.created_at > clock_timestamp() - interval '7 days'
        )
      )
  ),
  due as (
    select *,
      case
        when last_report is not null and last_report > clock_timestamp() - interval '7 days' and
             (last_checked is null or last_report > last_checked) then 'rescreen_report'
        when not rescreened and created_at <= clock_timestamp() - interval '24 hours' then 'rescreen_24h'
      end as check_trigger
    from candidates
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'linkId', id,
    'canonicalCode', canonical_code,
    'fullDestinationUrl', full_destination_url,
    'checkTrigger', check_trigger
  ) order by (check_trigger = 'rescreen_report') desc, created_at), '[]'::jsonb)
  from (
    select * from due
    where check_trigger is not null
    order by (check_trigger = 'rescreen_report') desc, created_at
    limit greatest(1, least(coalesce(p_limit, 20), 100))
  ) picked;
$$;

-- Records one re-screen verdict. A blocked verdict on an approved link moves
-- it to safety=blocked (no redirect, no discovery), writes a moderation audit
-- note, and queues the founder notification, all in one transaction.
create or replace function public.record_safety_check_v1(
  p_environment text,
  p_link_id uuid,
  p_trigger text,
  p_verdict text,
  p_provider text,
  p_policy_version text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  link_row public.canonical_links%rowtype;
begin
  if p_environment not in ('local', 'staging', 'production') or
     p_trigger not in ('rescreen_24h', 'rescreen_report') or
     (p_environment = 'production' and p_provider = 'deterministic') then
    raise exception 'invalid safety check' using errcode = '22023';
  end if;

  select * into link_row from public.canonical_links where id = p_link_id for update;
  if not found then
    raise exception 'unknown link' using errcode = '22023';
  end if;

  insert into public.safety_checks (link_id, environment, check_trigger, verdict, provider, policy_version)
  values (p_link_id, p_environment, p_trigger, p_verdict, p_provider, p_policy_version);

  if p_verdict = 'blocked' and link_row.safety_state = 'approved' then
    update public.canonical_links
    set safety_state = 'blocked', updated_at = clock_timestamp()
    where id = p_link_id;

    insert into public.moderation_actions (link_id, actor_principal_id, action_type, reason_code, reason_detail)
    values (p_link_id, 'system:safety-screening', 'note', 'safety_block',
            'Automatic re-screening block (' || p_provider || ', ' || p_policy_version || ', ' || p_trigger || ').');

    perform public.enqueue_safety_block_notification_v1(p_environment, p_link_id);
    return jsonb_build_object('kind', 'recorded', 'blocked', true);
  end if;

  return jsonb_build_object('kind', 'recorded', 'blocked', false);
end;
$$;

revoke all on function public.safety_denylist_match_v1(text) from public, anon, authenticated;
revoke all on function public.create_guest_link_v3(
  text, text, text, text, text, text, text, text, text, text,
  text, text, text, text, text, text, text, text, text, text
) from public, anon, authenticated;
revoke all on function public.safety_rescreen_due_v1(integer) from public, anon, authenticated;
revoke all on function public.record_safety_check_v1(text, uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.safety_denylist_match_v1(text) to service_role;
grant execute on function public.create_guest_link_v3(
  text, text, text, text, text, text, text, text, text, text,
  text, text, text, text, text, text, text, text, text, text
) to service_role;
grant execute on function public.safety_rescreen_due_v1(integer) to service_role;
grant execute on function public.record_safety_check_v1(text, uuid, text, text, text, text) to service_role;

commit;
