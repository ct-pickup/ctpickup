-- The two fixes that are written but not yet applied to production (PR #35 and PR #37), as the rehearsal needs them to run the whole day:
--   payment_method also allows 'manual' (admin Mark paid), status also allows 'claim_rejected' (admin Reject).
-- Same statements those migration files run. Left out when REHEARSAL_PENDING_FIXES=0, which shows Mark paid and Reject failing.
alter table public.tournament_captains drop constraint if exists tournament_captains_payment_method_check;
alter table public.tournament_captains add constraint tournament_captains_payment_method_check
  check (payment_method = any (array['stripe','zelle','paypal','manual']));
alter table public.tournament_captains drop constraint if exists tournament_captains_status_check;
alter table public.tournament_captains add constraint tournament_captains_status_check
  check (status = any (array['claim_submitted','payment_pending','payment_received','roster_pending','verification_in_progress','flagged_for_review','confirmed','released_expired','cancelled','claim_rejected']));
