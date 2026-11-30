-- Add a cursor-based, optionally guild-scoped expiry sweep. Keep the previous
-- entry point for application rollback. After stopping the new binary, a
-- reviewed schema rollback may drop only this new function and its ledger row.
CREATE OR REPLACE FUNCTION public.reconcile_expired_quota_reservation_page(
  p_limit INTEGER,
  p_guild_id TEXT,
  p_after_expiry TIMESTAMPTZ,
  p_after_key TEXT
) RETURNS TABLE(
  processed INTEGER,
  committed INTEGER,
  released INTEGER,
  failed INTEGER,
  next_expiry TEXT,
  next_key TEXT
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $reconcile_expired_quota_reservation_page$
DECLARE
  v_candidate RECORD;
  v_current public.quota_usage_reservations%ROWTYPE;
  v_lifecycle RECORD;
  v_processed INTEGER := 0;
  v_committed INTEGER := 0;
  v_released INTEGER := 0;
  v_failed INTEGER := 0;
  v_lock_timeout TEXT := current_setting('lock_timeout');
  v_scan_limit INTEGER;
  v_scanned INTEGER := 0;
  v_last_expiry TIMESTAMPTZ;
  v_last_key TEXT;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'reconciliation limit must be between 1 and 1000'
      USING ERRCODE = '22023';
  END IF;
  v_scan_limit := LEAST(10000, p_limit * 10);

  IF (p_after_expiry IS NULL) <> (p_after_key IS NULL) THEN
    RAISE EXCEPTION 'reconciliation cursor requires expiry and key' USING ERRCODE = '22023';
  END IF;

  IF NOT pg_catalog.pg_try_advisory_xact_lock(700096021) THEN
    RETURN QUERY SELECT 0, 0, 0, 0, to_char(p_after_expiry AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US+00'), p_after_key;
    RETURN;
  END IF;

  FOR v_candidate IN
    SELECT r.idempotency_key, r.guild_id, r.usage_date, r.expires_at
    FROM public.quota_usage_reservations r
    WHERE r.status IN ('reserved', 'attempted')
      AND r.expires_at <= NOW()
      AND (p_guild_id IS NULL OR r.guild_id = p_guild_id)
      AND (p_after_expiry IS NULL OR (r.expires_at, r.idempotency_key) > (p_after_expiry, p_after_key))
      AND (r.status = 'reserved' OR r.resource <> 'images'
           OR r.reported_actual_amount IS NOT NULL)
      AND (r.status = 'reserved' OR (r.resource <> 'voice_minutes' AND NOT r.journaled_provider_start)
           OR r.reported_actual_amount IS NOT NULL)
    ORDER BY r.expires_at, r.idempotency_key
    LIMIT v_scan_limit
  LOOP
    EXIT WHEN v_processed >= p_limit;
    v_scanned := v_scanned + 1;
    v_last_expiry := v_candidate.expires_at;
    v_last_key := v_candidate.idempotency_key;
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
      WHERE r.idempotency_key = v_candidate.idempotency_key
        AND r.guild_id = v_candidate.guild_id AND r.usage_date = v_candidate.usage_date;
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

  IF v_scanned < v_scan_limit AND v_processed < p_limit THEN
    -- End of scan: wrap on the next pass so locked reservations remain eligible.
    v_last_expiry := NULL;
    v_last_key := NULL;
  END IF;

  -- Text retains PostgreSQL's full timestamp precision for the next query.
  RETURN QUERY SELECT v_processed, v_committed, v_released, v_failed,
    to_char(v_last_expiry AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US+00'), v_last_key;
END;
$reconcile_expired_quota_reservation_page$;

REVOKE EXECUTE ON FUNCTION public.reconcile_expired_quota_reservation_page(INTEGER, TEXT, TIMESTAMPTZ, TEXT)
FROM PUBLIC, anon, authenticated;

DO $quota_reconciliation_acl$
DECLARE
  grantee_name NAME;
  page CONSTANT REGPROCEDURE :=
    'public.reconcile_expired_quota_reservation_page(integer,text,timestamptz,text)'::regprocedure;
BEGIN
  IF to_regrole('authenticator') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.reconcile_expired_quota_reservation_page(INTEGER, TEXT, TIMESTAMPTZ, TEXT)
    FROM authenticator;
  END IF;

  FOR grantee_name IN
    SELECT DISTINCT role.rolname
    FROM pg_proc routine
    CROSS JOIN LATERAL aclexplode(routine.proacl) acl
    JOIN pg_roles role ON role.oid = acl.grantee
    WHERE routine.oid = 'public.reconcile_expired_quota_reservations(integer)'::regprocedure
      AND acl.privilege_type = 'EXECUTE'
      AND role.rolname NOT IN ('anon', 'authenticated', 'authenticator')
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', page, grantee_name);
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'authenticator')
      AND has_function_privilege(oid, page, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'Unexpected API access to quota reconciliation';
  END IF;
END;
$quota_reconciliation_acl$;
