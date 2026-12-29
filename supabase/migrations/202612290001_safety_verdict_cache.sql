begin;

-- Safety verdict cache (Feature Inventory Order 47, cost control).
-- Creation reuses a Web Risk verdict for the same screening URI for 24 hours,
-- so repeated or bot-driven creations of one destination make one provider
-- call. Only the SHA-256 of the screening URI is stored (the URI already has
-- its fragment removed, and private destinations are reduced to their
-- origin). Re-screening never reads this cache. The daily provider budget uses
-- the existing rate_limit_counters table (limit class 'safety-provider').

create table public.safety_verdict_cache (
  environment text not null check (environment in ('local', 'staging', 'production')),
  uri_hash text not null check (uri_hash ~ '^[0-9a-f]{64}$'),
  verdict text not null check (verdict in ('approved', 'blocked')),
  provider text not null check (provider = 'google-web-risk'),
  policy_version text not null check (policy_version ~ '^r1-safety-v[0-9]+$'),
  checked_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  primary key (environment, uri_hash),
  check (expires_at > checked_at)
);

create index safety_verdict_cache_expires_idx on public.safety_verdict_cache (expires_at);

alter table public.safety_verdict_cache enable row level security;
revoke all on public.safety_verdict_cache from anon, authenticated;

-- Returns {decision, provider, policyVersion} for an unexpired verdict made
-- under the same policy version, or null.
create or replace function public.safety_verdict_cache_get_v1(
  p_environment text,
  p_uri_hash text,
  p_policy_version text
) returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select jsonb_build_object('decision', c.verdict, 'provider', c.provider, 'policyVersion', c.policy_version)
  from public.safety_verdict_cache c
  where c.environment = p_environment
    and c.uri_hash = p_uri_hash
    and c.policy_version = p_policy_version
    and c.expires_at > clock_timestamp();
$$;

create or replace function public.safety_verdict_cache_put_v1(
  p_environment text,
  p_uri_hash text,
  p_verdict text,
  p_provider text,
  p_policy_version text,
  p_ttl_seconds integer
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if p_ttl_seconds is null or p_ttl_seconds not between 60 and 604800 then
    raise exception 'invalid verdict cache ttl' using errcode = '22023';
  end if;
  insert into public.safety_verdict_cache as c (
    environment, uri_hash, verdict, provider, policy_version, checked_at, expires_at
  ) values (
    p_environment, p_uri_hash, p_verdict, p_provider, p_policy_version,
    clock_timestamp(), clock_timestamp() + make_interval(secs => p_ttl_seconds)
  )
  on conflict (environment, uri_hash) do update
    set verdict = excluded.verdict,
        provider = excluded.provider,
        policy_version = excluded.policy_version,
        checked_at = excluded.checked_at,
        expires_at = excluded.expires_at;
end;
$$;

create or replace function public.purge_safety_verdict_cache_v1()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  removed integer;
begin
  delete from public.safety_verdict_cache where expires_at < clock_timestamp();
  get diagnostics removed = row_count;
  return removed;
end;
$$;

revoke all on function public.safety_verdict_cache_get_v1(text, text, text) from public, anon, authenticated;
revoke all on function public.safety_verdict_cache_put_v1(text, text, text, text, text, integer) from public, anon, authenticated;
revoke all on function public.purge_safety_verdict_cache_v1() from public, anon, authenticated;
grant execute on function public.safety_verdict_cache_get_v1(text, text, text) to service_role;
grant execute on function public.safety_verdict_cache_put_v1(text, text, text, text, text, integer) to service_role;
grant execute on function public.purge_safety_verdict_cache_v1() to service_role;

-- Daily cleanup (pg_cron).
create extension if not exists pg_cron with schema pg_catalog;
select cron.unschedule(jobid) from cron.job where jobname = 'op4n_purge_safety_verdict_cache';
select cron.schedule(
  'op4n_purge_safety_verdict_cache',
  '37 3 * * *',
  'select public.purge_safety_verdict_cache_v1();'
);

commit;
