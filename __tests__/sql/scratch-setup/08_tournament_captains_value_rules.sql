-- tournament_captains with production's value rules, and the columns the tournament code writes.
-- status: production's exact rule (nine values; no 'claim_rejected'). The fix migration 20261204000000 is NOT applied by setup.sh.
-- payment_method: stripe, zelle, paypal, manual, the rule production has after the manual payment fix; it is only created here when no
-- earlier setup file made one, so a setup that starts from the older three value rule keeps it.
alter table public.tournament_captains
  add column if not exists captain_verified boolean default false,
  add column if not exists payment_method text,
  add column if not exists payment_received_at timestamptz,
  add column if not exists payment_requested_at timestamptz,
  add column if not exists payment_due_at timestamptz,
  add column if not exists players_paid integer default 0,
  add column if not exists expected_players integer,
  add column if not exists captain_instagram text,
  add column if not exists claim_submitted_at timestamptz,
  add column if not exists ip text,
  add column if not exists user_agent text;

create table if not exists public.admin_audit_log (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid,
  action text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.tournament_captains drop constraint if exists tournament_captains_status_check;
alter table public.tournament_captains
  add constraint tournament_captains_status_check CHECK (status = ANY (ARRAY['claim_submitted','payment_pending','payment_received','roster_pending','verification_in_progress','flagged_for_review','confirmed','released_expired','cancelled']));

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_payment_method_check') then
    alter table public.tournament_captains
      add constraint tournament_captains_payment_method_check CHECK (payment_method = ANY (ARRAY['stripe','zelle','paypal','manual']));
  end if;
end $$;
