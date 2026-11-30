-- Downgrade after stopping quota admission and draining its journals.
-- Restore only release_quota_usage from 027_atomic_quota_reservations.sql
-- and reconcile_expired_quota_reservations from
-- 20261129164803_guard_journaled_provider_quota_attempts.sql before dropping
-- the receipt predicate and the two recovery functions.
-- Remove the migration from each applicable ledger in the same transaction.
-- See docs/QUOTA_RECOVERY.md.

CREATE OR REPLACE FUNCTION public.release_unconfirmed_quota_admission(p_key TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $release_unconfirmed_quota_admission$
DECLARE
  v_status TEXT;
BEGIN
  -- The reservation transaction holds this key until COMMIT or ROLLBACK.
  PERFORM pg_advisory_xact_lock(hashtextextended('silo:quota-reservation:' || p_key, 0));
  SELECT status INTO v_status FROM public.quota_usage_reservations WHERE idempotency_key = p_key;
  IF NOT FOUND OR v_status = 'released' THEN RETURN TRUE; END IF;
  IF v_status <> 'reserved' THEN RETURN FALSE; END IF;
  SELECT status INTO v_status FROM public.release_quota_usage(p_key, 'admission_reply_lost');
  RETURN v_status = 'released';
END;
$release_unconfirmed_quota_admission$;

CREATE OR REPLACE FUNCTION public.cancel_undispatched_quota_usage(p_key TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $cancel_undispatched_quota_usage$
DECLARE
  v_guild_id TEXT;
  v_usage_date DATE;
BEGIN
  SELECT guild_id, usage_date INTO v_guild_id, v_usage_date
  FROM public.quota_usage_reservations WHERE idempotency_key = p_key;
  IF NOT FOUND THEN RETURN FALSE; END IF;

  INSERT INTO public.guild_daily_usage (guild_id, usage_date) VALUES (v_guild_id, v_usage_date)
  ON CONFLICT ON CONSTRAINT guild_daily_usage_pkey DO NOTHING;
  PERFORM 1 FROM public.guild_daily_usage
  WHERE guild_id = v_guild_id AND usage_date = v_usage_date FOR UPDATE;

  -- Only the caller that confirmed the attempt and observed cancellation
  -- before dispatch may request this transition.
  UPDATE public.quota_usage_reservations
  SET status = 'released', reason = 'dispatch_cancelled', attempted_at = NULL,
      finalized_at = NOW(), updated_at = NOW()
  WHERE idempotency_key = p_key AND status IN ('reserved', 'attempted')
    AND NOT journaled_provider_start AND reported_actual_amount IS NULL;
  IF FOUND THEN RETURN TRUE; END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.quota_usage_reservations
    WHERE idempotency_key = p_key AND status = 'released'
  );
END;
$cancel_undispatched_quota_usage$;

CREATE OR REPLACE FUNCTION app_private.has_legacy_image_release_receipt(p_key TEXT, p_created_at TIMESTAMPTZ)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $receipt$
  SELECT EXISTS (
    SELECT 1 FROM app_private.image_rejection_reason_rewrite_receipts
    WHERE idempotency_key = p_key AND reservation_created_at = p_created_at
  );
$receipt$;

REVOKE ALL ON FUNCTION public.release_unconfirmed_quota_admission(TEXT),
  public.cancel_undispatched_quota_usage(TEXT),
  app_private.has_legacy_image_release_receipt(TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_unconfirmed_quota_admission(TEXT),
  public.cancel_undispatched_quota_usage(TEXT),
  app_private.has_legacy_image_release_receipt(TEXT, TIMESTAMPTZ)
  TO service_role;
GRANT USAGE ON SCHEMA app_private TO service_role;

DO $compatibility$
DECLARE
  v_definition TEXT := pg_get_functiondef('public.release_quota_usage(text,text)'::regprocedure);
  v_old TEXT := $old$IF v_reservation.reason IS DISTINCT FROM v_reason THEN$old$;
  v_new TEXT := $new$IF v_reservation.reason IS DISTINCT FROM v_reason AND NOT (CASE
      WHEN v_reason = 'provider_model_not_found'
        AND v_reservation.reason = 'legacy_provider_model_not_found'
        AND v_reservation.rejection_request_id IS NULL
      THEN app_private.has_legacy_image_release_receipt(v_reservation.idempotency_key, v_reservation.created_at)
      ELSE FALSE
    END) THEN$new$;
  v_role NAME;
BEGIN
  IF to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.release_unconfirmed_quota_admission(TEXT),
      public.cancel_undispatched_quota_usage(TEXT),
      app_private.has_legacy_image_release_receipt(TEXT, TIMESTAMPTZ) FROM authenticator;
  END IF;
  IF strpos(v_definition, v_new) = 0 THEN
    IF length(v_definition) - length(replace(v_definition, v_old, '')) <> length(v_old) THEN
      RAISE EXCEPTION 'Unexpected quota release function definition';
    END IF;
    EXECUTE replace(v_definition, v_old, v_new);
  END IF;
  -- Preserve explicitly provisioned backend roles without exposing receipts.
  FOR v_role IN
    SELECT DISTINCT r.rolname
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(p.proacl) a
    JOIN pg_roles r ON r.oid = a.grantee
    WHERE p.oid = 'public.release_quota_usage(text,text)'::regprocedure
      AND a.privilege_type = 'EXECUTE'
      AND r.rolname NOT IN ('anon', 'authenticated', 'authenticator')
  LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA app_private TO %I', v_role);
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION public.release_unconfirmed_quota_admission(text),
       public.cancel_undispatched_quota_usage(text),
       app_private.has_legacy_image_release_receipt(text, timestamptz) TO %I', v_role
    );
  END LOOP;
END;
$compatibility$;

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
        INSERT INTO public.guild_daily_usage (guild_id, usage_date)
        VALUES (v_candidate.guild_id, v_candidate.usage_date)
        ON CONFLICT ON CONSTRAINT guild_daily_usage_pkey DO NOTHING;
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
