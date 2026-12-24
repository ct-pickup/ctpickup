-- Keeps proof of every signed waiver even after the account is deleted.
-- user_waiver_acceptance is tied to auth.users with on delete cascade, so deleting an account erased the waiver row.
-- This archive has NO foreign key on purpose, is readable only by the service role / SQL editor (RLS on, no policies),
-- is back-filled from every waiver on file, and is kept up to date by triggers. Purely additive; safe to run twice.

create table if not exists public.waiver_acceptance_archive (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  version text not null,
  accepted_at timestamptz not null,
  email text,
  first_name text,
  last_name text,
  archived_at timestamptz not null default now(),
  unique (user_id, version)
);

alter table public.waiver_acceptance_archive enable row level security;

-- Back-fill: every waiver on file today.
insert into public.waiver_acceptance_archive (user_id, version, accepted_at, email, first_name, last_name)
select w.user_id, w.version, w.accepted_at, u.email, p.first_name, p.last_name
from public.user_waiver_acceptance w
left join auth.users u on u.id = w.user_id
left join public.profiles p on p.id = w.user_id
on conflict (user_id, version) do nothing;

-- Keep copying: on every new acceptance, and again just before a row is removed (fills any blanks, never overwrites).
create or replace function public.archive_waiver_acceptance()
returns trigger
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  r public.user_waiver_acceptance;
begin
  if tg_op = 'DELETE' then r := old; else r := new; end if;
  insert into public.waiver_acceptance_archive (user_id, version, accepted_at, email, first_name, last_name)
  select r.user_id, r.version, r.accepted_at, u.email, p.first_name, p.last_name
  from (select 1) x
  left join auth.users u on u.id = r.user_id
  left join public.profiles p on p.id = r.user_id
  on conflict (user_id, version) do update set
    email = coalesce(public.waiver_acceptance_archive.email, excluded.email),
    first_name = coalesce(public.waiver_acceptance_archive.first_name, excluded.first_name),
    last_name = coalesce(public.waiver_acceptance_archive.last_name, excluded.last_name);
  return null;
end;
$$;

drop trigger if exists archive_waiver_after_insert on public.user_waiver_acceptance;
create trigger archive_waiver_after_insert
  after insert on public.user_waiver_acceptance
  for each row execute function public.archive_waiver_acceptance();

drop trigger if exists archive_waiver_before_delete on public.user_waiver_acceptance;
create trigger archive_waiver_before_delete
  before delete on public.user_waiver_acceptance
  for each row execute function public.archive_waiver_acceptance();
