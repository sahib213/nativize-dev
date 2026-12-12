\set ON_ERROR_STOP on

create role anon;
create role authenticated;
create role service_role bypassrls;
create table public.migration_projects (id uuid primary key);
\ir ../supabase/migrations/20261212075515_migration_background_jobs.sql

insert into public.migration_projects values ('a0000000-0000-4000-8000-000000000001'), ('a0000000-0000-4000-8000-000000000002');
insert into public.migration_background_jobs (project_id, sealed) values
  ('a0000000-0000-4000-8000-000000000001', 'fixture-ciphertext-1'), ('a0000000-0000-4000-8000-000000000002', 'fixture-ciphertext-2');

do $$ begin
  if has_table_privilege('authenticated', 'public.migration_background_jobs', 'select')
     or has_function_privilege('anon', 'public.claim_migration_background_job()', 'execute') then
    raise exception 'Job secrets exposed to a public role';
  end if;
end $$;

set role service_role;
do $$ declare first_job public.migration_background_jobs; second_job public.migration_background_jobs;
begin
  select * into first_job from public.claim_migration_background_job();
  select * into second_job from public.claim_migration_background_job();
  if first_job.status is distinct from 'running' or first_job.attempts is distinct from 1 or first_job.lease_id is null
    or second_job.lease_id is null or first_job.project_id = second_job.project_id then
    raise exception 'Leasing did not give each worker a distinct job';
  end if;
  update public.migration_background_jobs set lease_until=now()-interval '1 second', expires_at=now()-interval '1 second' where project_id=first_job.project_id;
  update public.migration_background_jobs set lease_until=now()-interval '1 second', cancel_requested=true where project_id=second_job.project_id;
  perform public.claim_migration_background_job();
  if exists (select 1 from public.migration_background_jobs where sealed is not null or lease_id is not null)
    or (select status from public.migration_background_jobs where project_id=first_job.project_id) <> 'expired'
    or (select status from public.migration_background_jobs where project_id=second_job.project_id) <> 'cancelled' then
    raise exception 'Expiry or cancellation retained secrets';
  end if;
end $$;
