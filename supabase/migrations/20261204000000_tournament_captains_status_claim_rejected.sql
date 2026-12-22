-- tournament_captains.status: allow 'claim_rejected' (the admin "Reject" action).
-- Additive and safe to run twice. NOT applied by this change; it is a file only.
--
-- WHY: production has CHECK tournament_captains_status_check, which this repository never contained. Its list is: claim_submitted,
-- payment_pending, payment_received, roster_pending, verification_in_progress, flagged_for_review, confirmed, released_expired, cancelled.
-- "Reject" (app/api/admin/tournaments/route.ts, reject_captain_claim) writes status = 'claim_rejected', which that list does not contain, so
-- production answers "new row for relation tournament_captains violates check constraint tournament_captains_status_check" and the claim stays
-- as it was. The app also reads 'claim_rejected' (the captain's claim screen, the payment instructions route, Mark paid), so it is a real value.
--
-- WHAT IT DOES: replaces only that one constraint with the same list plus 'claim_rejected'. Every existing value stays, so every row that passes
-- today passes after. The payment method rule (tournament_captains_payment_method_check) is not touched. No app change is needed.
--
-- READ ONLY CHECKS (safe on production; run the first three BEFORE, the last two AFTER):
--   -- before: the rule as it is today. Expect exactly the nine values above.
--   select pg_get_constraintdef(oid) from pg_constraint
--    where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_status_check';
--   -- before: which statuses exist now (every one must be in the new list; they all are, they passed the old rule)
--   select status, count(*) from public.tournament_captains group by 1 order by 1;
--   -- before: how many rejected rows (expect 0: production could never save one)
--   select count(*) from public.tournament_captains where status = 'claim_rejected';
--   -- after: the rule. Expect the nine values and claim_rejected.
--   select pg_get_constraintdef(oid) from pg_constraint
--    where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_status_check';
--   -- after: rejected rows so far (0 until the first Reject)
--   select count(*) from public.tournament_captains where status = 'claim_rejected';
--
-- ROLLBACK (manual). Restores the old nine values. Only safe while no claim is rejected, so it checks first and REFUSES (raises, changes
-- nothing) if any row has status = 'claim_rejected'. Run the block between the two marker lines after removing the leading "-- " from each line.
-- >>> ROLLBACK BEGIN
-- begin;
-- do $rb$
-- declare
--   n integer;
-- begin
--   if to_regclass('public.tournament_captains') is null then
--     return;
--   end if;
--   select count(*) into n from public.tournament_captains where status = 'claim_rejected';
--   if n > 0 then
--     raise exception 'rollback refused: % claim(s) have status = claim_rejected. Move those claims to another status first.', n;
--   end if;
--   alter table public.tournament_captains drop constraint if exists tournament_captains_status_check;
--   alter table public.tournament_captains
--     add constraint tournament_captains_status_check check (status = any (array['claim_submitted','payment_pending','payment_received','roster_pending','verification_in_progress','flagged_for_review','confirmed','released_expired','cancelled']));
-- end
-- $rb$;
-- commit;
-- <<< ROLLBACK END

begin;

do $m$
begin
  if to_regclass('public.tournament_captains') is null then
    return;
  end if;
  -- the column must be there (it is in production); never create the constraint against a table without it
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'tournament_captains' and column_name = 'status'
  ) then
    return;
  end if;
  alter table public.tournament_captains drop constraint if exists tournament_captains_status_check;
  alter table public.tournament_captains
    add constraint tournament_captains_status_check check (status = any (array['claim_submitted','payment_pending','payment_received','roster_pending','verification_in_progress','flagged_for_review','confirmed','released_expired','cancelled','claim_rejected']));
end
$m$;

commit;
