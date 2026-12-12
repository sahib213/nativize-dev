create table public.migration_background_jobs (
  project_id uuid primary key references public.migration_projects(id) on delete cascade,
  status text not null default 'queued' check (status in ('queued','running','done','review','failed','cancelled','expired')),
  sealed text,
  checkpoint jsonb not null default '{}'::jsonb,
  summary jsonb not null default '{}'::jsonb,
  cancel_requested boolean not null default false,
  lease_id uuid,
  lease_until timestamptz,
  available_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours',
  updated_at timestamptz not null default now(),
  attempts integer not null default 0,
  notify boolean not null default false,
  check ((status in ('queued','running')) = (sealed is not null))
);
alter table public.migration_background_jobs enable row level security;
revoke all on public.migration_background_jobs from public, anon, authenticated;
grant select, insert, update, delete on public.migration_background_jobs to service_role;
create index migration_background_jobs_ready on public.migration_background_jobs(available_at, updated_at)
  where status in ('queued','running');

create function public.claim_migration_background_job()
returns setof public.migration_background_jobs
language plpgsql security invoker set search_path = '' as $$
begin
  update public.migration_background_jobs
    set status = case when cancel_requested then 'cancelled' when expires_at<=now() then 'expired' else 'failed' end,
        sealed=null, checkpoint='{}', lease_id=null, lease_until=null, updated_at=now()
    where status in ('queued','running') and (cancel_requested or expires_at<=now() or attempts>=4)
      and (lease_until is null or lease_until<=now());
  return query
    with next as (
      select project_id from public.migration_background_jobs
      where status in ('queued','running') and available_at<=now() and expires_at>now()
        and not cancel_requested and (lease_until is null or lease_until<=now())
      order by available_at, updated_at
      for update skip locked limit 1
    )
    update public.migration_background_jobs j
      set status='running', attempts=j.attempts+1, lease_id=gen_random_uuid(), lease_until=now()+interval '3 minutes', updated_at=now()
      from next where j.project_id=next.project_id returning j.*;
end;
$$;
revoke all on function public.claim_migration_background_job() from public, anon, authenticated;
grant execute on function public.claim_migration_background_job() to service_role;
