-- Re-read the reservation under a row lock after taking the guild/day lock.
-- Measurement-only writers can hold that row without holding the guild lock.
DO $skip_locked_quota_reservations$
DECLARE
  routine REGPROCEDURE;
  definition TEXT;
  before_lock TEXT;
  after_lock TEXT;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'public.reconcile_expired_quota_reservations(integer)'::regprocedure,
    'public.reconcile_expired_quota_reservation_page(integer,text,timestamptz,text)'::regprocedure
  ] LOOP
    definition := pg_get_functiondef(routine);
    before_lock :=
      CASE WHEN routine = 'public.reconcile_expired_quota_reservations(integer)'::regprocedure
        THEN 'WHERE r.idempotency_key = v_candidate.idempotency_key;'
        ELSE 'AND r.guild_id = v_candidate.guild_id AND r.usage_date = v_candidate.usage_date;'
      END || E'\n      IF NOT FOUND OR v_current.expires_at';
    after_lock := replace(before_lock, E';\n', E'\n      FOR UPDATE OF r SKIP LOCKED;\n');
    IF strpos(definition, after_lock) > 0 THEN CONTINUE; END IF;
    IF length(definition) - length(replace(definition, before_lock, '')) <> length(before_lock) THEN
      RAISE EXCEPTION 'Unexpected quota reconciliation definition for %', routine;
    END IF;
    EXECUTE replace(definition, before_lock, after_lock);
  END LOOP;
END;
$skip_locked_quota_reservations$;

-- For a reviewed schema rollback, restore the immediately preceding routine
-- definitions and their ledger state without reopening quota admission.
