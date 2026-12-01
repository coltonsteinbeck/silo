-- Bound guild-scoped sweeps and release locks for skipped candidates.
CREATE INDEX IF NOT EXISTS quota_usage_reservations_guild_expiry_idx
ON public.quota_usage_reservations (guild_id, expires_at, idempotency_key)
WHERE status IN ('reserved', 'attempted')
  AND (status = 'reserved' OR resource <> 'images' OR reported_actual_amount IS NOT NULL)
  AND (status = 'reserved' OR (resource <> 'voice_minutes' AND NOT journaled_provider_start)
       OR reported_actual_amount IS NOT NULL);

DO $bound_quota_expiry_sweeps$
DECLARE
  routine REGPROCEDURE;
  definition TEXT;
  old_skip CONSTANT TEXT := E'THEN\n        CONTINUE;\n      END IF;\n\n      v_processed := v_processed + 1;';
  new_skip CONSTANT TEXT := E'THEN\n        RAISE EXCEPTION USING ERRCODE = ''P7101'', MESSAGE = ''Skip quota candidate'';\n      END IF;\n\n      v_processed := v_processed + 1;';
  old_handler CONSTANT TEXT := E'    EXCEPTION WHEN OTHERS THEN\n      v_failed := v_failed + 1;';
  new_handler CONSTANT TEXT := E'    EXCEPTION\n      WHEN SQLSTATE ''P7101'' THEN NULL;\n      WHEN OTHERS THEN v_failed := v_failed + 1;';
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'public.reconcile_expired_quota_reservations(integer)'::regprocedure,
    'public.reconcile_expired_quota_reservation_page(integer,text,timestamptz,text)'::regprocedure
  ] LOOP
    definition := pg_get_functiondef(routine);
    IF strpos(definition, new_skip) > 0 AND strpos(definition, new_handler) > 0 THEN CONTINUE; END IF;
    IF strpos(definition, 'FOR UPDATE OF r SKIP LOCKED') = 0
      OR length(definition) - length(replace(definition, old_skip, '')) <> length(old_skip)
      OR length(definition) - length(replace(definition, old_handler, '')) <> length(old_handler)
    THEN
      RAISE EXCEPTION 'Unexpected quota expiry sweep definition for %', routine;
    END IF;
    -- The existing exception block rolls back row locks from this candidate only.
    EXECUTE replace(replace(definition, old_skip, new_skip), old_handler, new_handler);
  END LOOP;
END;
$bound_quota_expiry_sweeps$;

-- For an approved schema downgrade, restore the previous sweep definitions,
-- remove this migration's ledger entries, and drop the guild expiry index.
