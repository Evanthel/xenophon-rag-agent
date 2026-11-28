begin;
do $$
declare
  result record;
  n integer;
begin
  if has_function_privilege('anon', 'public.consume_public_request_limit(text,text,integer,integer)', 'execute')
    or has_function_privilege('authenticated', 'public.consume_public_request_limit(text,text,integer,integer)', 'execute')
    or has_table_privilege('anon', 'public.public_request_limits', 'select') then
    raise exception 'Public roles can access quota storage';
  end if;
  if not has_function_privilege('service_role', 'public.consume_public_request_limit(text,text,integer,integer)', 'execute') then
    raise exception 'Service role cannot consume quota';
  end if;

  for n in 1..2 loop
    select * into result from public.consume_public_request_limit('rag-chat', repeat('a', 64), 2, 4);
    if not result.allowed then raise exception 'Quota denied too early'; end if;
  end loop;
  select * into result from public.consume_public_request_limit('rag-chat', repeat('a', 64), 2, 4);
  if result.allowed or result.retry_after_seconds not between 1 and 60 then
    raise exception 'Client quota was bypassed';
  end if;
  select * into result from public.consume_public_request_limit('rag-chat', repeat('b', 64), 2, 4);
  if not result.allowed then raise exception 'Separate client denied too early'; end if;
  select * into result from public.consume_public_request_limit('rag-chat', repeat('c', 64), 2, 4);
  if result.allowed then raise exception 'Global quota bypassed by rotating clients'; end if;

  update public.public_request_limits set reset_at = now() - interval '1 second';
  select * into result from public.consume_public_request_limit('rag-chat', repeat('a', 64), 2, 4);
  if not result.allowed then raise exception 'Expired quota did not reset'; end if;

  insert into public.public_request_limits values ('expired-test', 1, now() - interval '2 hours');
  perform public.consume_public_request_limit('search-knowledge', repeat('d', 64), 2, 4);
  if exists (select from public.public_request_limits where bucket_key = 'expired-test') then
    raise exception 'Expired client identifiers were not pruned';
  end if;
end;
$$;
rollback;
