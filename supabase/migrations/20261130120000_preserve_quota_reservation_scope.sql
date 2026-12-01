-- Remove the two table-wide policies added by 20261129192000. PostgreSQL
-- combines permissive policies with OR, so those policies bypassed custom
-- guild scopes. Custom row policies and the service_role policy remain in place.
DROP POLICY IF EXISTS quota_backend_read ON public.quota_usage_reservations;
DROP POLICY IF EXISTS quota_backend_update ON public.quota_usage_reservations;

-- For rollback, restore only the previous reconciler definition from
-- 20261129235900_confirm_quota_recovery.sql. Keep the scoped reservation
-- policies and update every applicable migration ledger in the same transaction.
-- See docs/QUOTA_RECOVERY.md.

CREATE OR REPLACE FUNCTION public.reconcile_expired_quota_reservations(
  p_limit INTEGER DEFAULT 100
) RETURNS TABLE(
  processed INTEGER,
  committed INTEGER,
  released INTEGER,
  failed INTEGER
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $reconcile_expired_quota_reservations$
DECLARE
  v_candidate RECORD;
  v_current public.quota_usage_reservations%ROWTYPE;
  v_lifecycle RECORD;
  v_processed INTEGER := 0;
  v_committed INTEGER := 0;
  v_released INTEGER := 0;
  v_failed INTEGER := 0;
  v_lock_timeout TEXT := current_setting('lock_timeout');
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'reconciliation limit must be between 1 and 1000'
      USING ERRCODE = '22023';
  END IF;

  IF NOT pg_catalog.pg_try_advisory_xact_lock(700096021) THEN
    RETURN QUERY SELECT 0, 0, 0, 0;
    RETURN;
  END IF;

  FOR v_candidate IN
    SELECT r.idempotency_key, r.guild_id, r.usage_date
    FROM public.quota_usage_reservations r
    WHERE r.status IN ('reserved', 'attempted')
      AND r.expires_at <= NOW()
      AND (r.status = 'reserved' OR r.resource <> 'images'
           OR r.reported_actual_amount IS NOT NULL)
      AND (r.status = 'reserved' OR (r.resource <> 'voice_minutes' AND NOT r.journaled_provider_start)
           OR r.reported_actual_amount IS NOT NULL)
    ORDER BY r.expires_at, r.idempotency_key
    LIMIT LEAST(10000, p_limit * 10)
  LOOP
    EXIT WHEN v_processed >= p_limit;
    BEGIN
      -- Marking and committing take the guild/day lock before modifying a
      -- reservation. Re-read eligibility while holding that same lock.
      PERFORM 1 FROM public.guild_daily_usage
      WHERE guild_id = v_candidate.guild_id AND usage_date = v_candidate.usage_date
      FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        -- An existing row was locked. A missing aggregate can be recreated.
        IF EXISTS (
          SELECT 1 FROM public.guild_daily_usage
          WHERE guild_id = v_candidate.guild_id AND usage_date = v_candidate.usage_date
        ) THEN CONTINUE; END IF;
        -- A concurrent insert may own the unique index entry before its
        -- row is visible. Skip that guild rather than waiting for its writer.
        BEGIN
          PERFORM set_config('lock_timeout', '1ms', TRUE);
          INSERT INTO public.guild_daily_usage (guild_id, usage_date)
          VALUES (v_candidate.guild_id, v_candidate.usage_date)
          ON CONFLICT ON CONSTRAINT guild_daily_usage_pkey DO NOTHING;
          PERFORM set_config('lock_timeout', v_lock_timeout, TRUE);
        EXCEPTION WHEN lock_not_available THEN
          CONTINUE;
        END;
        PERFORM 1 FROM public.guild_daily_usage
        WHERE guild_id = v_candidate.guild_id AND usage_date = v_candidate.usage_date
        FOR UPDATE SKIP LOCKED;
        IF NOT FOUND THEN CONTINUE; END IF;
      END IF;

      SELECT r.* INTO v_current FROM public.quota_usage_reservations r
      WHERE r.idempotency_key = v_candidate.idempotency_key;
      IF NOT FOUND OR v_current.expires_at > NOW()
        OR v_current.status NOT IN ('reserved', 'attempted')
        OR (v_current.status = 'attempted' AND v_current.reported_actual_amount IS NULL
            AND (v_current.journaled_provider_start OR v_current.resource IN ('images', 'voice_minutes')))
      THEN
        CONTINUE;
      END IF;

      v_processed := v_processed + 1;
      IF v_current.status = 'reserved' THEN
        SELECT *
        INTO v_lifecycle
        FROM public.release_quota_usage(
          v_candidate.idempotency_key,
          'expired_before_attempt'
        );
        IF v_lifecycle.status = 'released' AND NOT v_lifecycle.idempotent THEN
          v_released := v_released + 1;
        END IF;
      ELSE
        SELECT *
        INTO v_lifecycle
        FROM public.commit_quota_usage(
          v_candidate.idempotency_key,
          COALESCE(v_current.reported_actual_amount, v_current.reserved_amount)
        );
        IF v_lifecycle.status = 'committed' AND NOT v_lifecycle.idempotent THEN
          v_committed := v_committed + 1;
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
    END;
  END LOOP;

  RETURN QUERY SELECT v_processed, v_committed, v_released, v_failed;
END;
$reconcile_expired_quota_reservations$;
