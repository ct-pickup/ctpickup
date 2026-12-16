-- tournament_captains as production has it: the columns the tournament code reads and writes, and the two CHECK constraints that
-- are live in production but are in no migration in this repository. Tests that touch tournament_captains run against these real rules.
-- (Production's constraint definitions, as given by the owner, exactly.)
alter table public.tournament_captains
  add column if not exists captain_verified boolean default false,
  add column if not exists payment_method text,
  add column if not exists payment_received_at timestamptz,
  add column if not exists payment_requested_at timestamptz,
  add column if not exists payment_due_at timestamptz,
  add column if not exists players_paid integer default 0,
  add column if not exists expected_players integer,
  add column if not exists captain_instagram text,
  add column if not exists claim_submitted_at timestamptz;

create table if not exists public.admin_audit_log (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid,
  action text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.tournament_captains drop constraint if exists tournament_captains_payment_method_check;
alter table public.tournament_captains drop constraint if exists tournament_captains_status_check;
alter table public.tournament_captains
  add constraint tournament_captains_payment_method_check CHECK (payment_method = ANY (ARRAY['stripe','zelle','paypal']));
alter table public.tournament_captains
  add constraint tournament_captains_status_check CHECK (status = ANY (ARRAY['claim_submitted','payment_pending','payment_received','roster_pending','verification_in_progress','flagged_for_review','confirmed','released_expired','cancelled']));
