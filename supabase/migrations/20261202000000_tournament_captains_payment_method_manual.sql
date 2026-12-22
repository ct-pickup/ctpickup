-- tournament_captains.payment_method: allow 'manual' (the admin "Mark paid" action).
-- Additive and safe to run twice. NOT applied by this change; it is a file only.
--
-- WHY: production has CHECK tournament_captains_payment_method_check (payment_method = ANY (ARRAY['stripe','zelle','paypal'])), which this
-- repository never contained. Mark paid (lib/tournament/manualPayment.ts) writes payment_method = 'manual', so production answers it with
-- "new row for relation tournament_captains violates check constraint tournament_captains_payment_method_check" and the team stays unpaid.
--
-- WHAT IT DOES: replaces only that one constraint with the same rule plus 'manual' (stripe, zelle, paypal, manual). Every row that passes
-- today passes after. The status constraint (tournament_captains_status_check) is not touched. No app change is needed.
--
-- READ ONLY CHECKS (safe on production; run the first three BEFORE, the last two AFTER):
--   -- before: the rule as it is today. Expect exactly stripe, zelle, paypal.
--   select pg_get_constraintdef(oid) from pg_constraint
--    where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_payment_method_check';
--   -- before: which payment methods exist now (stripe, zelle, paypal or null; never manual yet)
--   select payment_method, count(*) from public.tournament_captains group by 1 order by 1;
--   -- before: how many manual rows (expect 0)
--   select count(*) from public.tournament_captains where payment_method = 'manual';
--   -- after: the rule. Expect stripe, zelle, paypal and manual.
--   select pg_get_constraintdef(oid) from pg_constraint
--    where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_payment_method_check';
--   -- after: manual rows so far (0 until the first Mark paid)
--   select count(*) from public.tournament_captains where payment_method = 'manual';
--
-- ROLLBACK (manual). Restores the old three values. Only safe while no team is marked paid by hand, so it checks first and REFUSES
-- (raises, changes nothing) if any row has payment_method = 'manual'. Run the block between the two marker lines after removing the
-- leading "-- " from each line.
-- >>> ROLLBACK BEGIN
-- begin;
-- do $rb$
-- declare
--   n integer;
-- begin
--   if to_regclass('public.tournament_captains') is null then
--     return;
--   end if;
--   select count(*) into n from public.tournament_captains where payment_method = 'manual';
--   if n > 0 then
--     raise exception 'rollback refused: % team(s) have payment_method = manual. Undo those payments first.', n;
--   end if;
--   alter table public.tournament_captains drop constraint if exists tournament_captains_payment_method_check;
--   alter table public.tournament_captains
--     add constraint tournament_captains_payment_method_check check (payment_method = any (array['stripe','zelle','paypal']));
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
     where table_schema = 'public' and table_name = 'tournament_captains' and column_name = 'payment_method'
  ) then
    return;
  end if;
  alter table public.tournament_captains drop constraint if exists tournament_captains_payment_method_check;
  alter table public.tournament_captains
    add constraint tournament_captains_payment_method_check check (payment_method = any (array['stripe','zelle','paypal','manual']));
end
$m$;

commit;
