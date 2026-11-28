create table public.public_request_limits (
  bucket_key text primary key,
  request_count integer not null check (request_count > 0),
  reset_at timestamptz not null
);
create index public_request_limits_reset_idx on public.public_request_limits (reset_at);
alter table public.public_request_limits enable row level security;
revoke all on public.public_request_limits from public, anon, authenticated;

-- Counters are shared by every Edge Function worker. Lock the global bucket
-- first so concurrent requests cannot exceed either quota through a race.
create function public.consume_public_request_limit(
  p_endpoint text,
  p_client_key text,
  p_client_limit integer,
  p_global_limit integer
)
returns table (allowed boolean, retry_after_seconds integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_reset timestamptz := date_trunc('minute', v_now) + interval '1 minute';
  v_count integer;
  v_key text;
  v_limit integer;
begin
  if p_endpoint not in ('rag-chat', 'search-knowledge', 'list-documents')
    or p_endpoint is null or p_client_key is null
    or p_client_key !~ '^[0-9a-f]{64}$'
    or p_client_limit is null or p_client_limit < 1 or p_client_limit > 1200
    or p_global_limit is null or p_global_limit < p_client_limit or p_global_limit > 10000 then
    raise exception 'Invalid request limit policy' using errcode = '22023';
  end if;

  -- Bound retention without an additional scheduled job. A bounded delete also
  -- avoids a large cleanup transaction after a quiet period.
  delete from public.public_request_limits where bucket_key in (
    select bucket_key from public.public_request_limits
    where reset_at < v_now - interval '1 hour' limit 100
    for update skip locked
  );

  foreach v_key in array array[p_endpoint || ':global', p_endpoint || ':client:' || p_client_key]
  loop
    v_limit := case when v_key = p_endpoint || ':global' then p_global_limit else p_client_limit end;
    insert into public.public_request_limits as counters (bucket_key, request_count, reset_at)
      values (v_key, 1, v_reset)
    on conflict (bucket_key) do update set
      request_count = case when counters.reset_at <= v_now then 1
        else least(counters.request_count + 1, v_limit + 1) end,
      reset_at = case when counters.reset_at <= v_now then v_reset else counters.reset_at end
    returning request_count into v_count;
    if v_count > v_limit then
      return query select false, greatest(1, ceil(extract(epoch from (v_reset - v_now)))::integer);
      return;
    end if;
  end loop;
  return query select true, 0;
end;
$$;

revoke all on function public.consume_public_request_limit(text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.consume_public_request_limit(text, text, integer, integer) to service_role;
