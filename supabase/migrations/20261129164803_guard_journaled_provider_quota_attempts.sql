-- SQL expiry alone never charges a journaled attempt without a measurement.
-- Separate authorization replay may use the reserved amount after expiry for
-- text, vision, and video when durable authorization exists and no
-- measurement arrived. Unknown image attempts require evidence-based review.
-- Legacy callers retain their existing settlement rules.
-- To revert, stop provider admission and drain the journal. Resolve any
-- journaled attempts before restoring the two expiry routines from
-- 20261126202219_preserve_measured_voice_quota.sql. In the same transaction,
-- drop the two new functions and journaled_provider_start. Remove this
-- migration from every applicable ledger using docs/QUOTA_RECOVERY.md.
-- Keep the schema and all ledger entries for an application-only rollback.

ALTER TABLE public.quota_usage_reservations
  ADD COLUMN IF NOT EXISTS journaled_provider_start BOOLEAN NOT NULL DEFAULT FALSE;

DO $journal_column_shape$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute a
    JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'public.quota_usage_reservations'::regclass
      AND a.attname = 'journaled_provider_start' AND NOT a.attisdropped
      AND a.atttypid = 'boolean'::regtype AND a.atttypmod = -1 AND a.attnotnull
      AND a.attgenerated = '' AND pg_get_expr(d.adbin, d.adrelid) = 'false'
  ) THEN
    RAISE EXCEPTION 'Incompatible journaled provider flag definition';
  END IF;
END;
$journal_column_shape$;

CREATE OR REPLACE FUNCTION public.mark_journaled_provider_quota_attempted(p_key TEXT)
RETURNS TABLE(
  idempotency_key TEXT, status TEXT, reserved_amount INTEGER, actual_amount INTEGER,
  usage_date DATE, idempotent BOOLEAN
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $mark_journaled_provider_quota_attempted$
BEGIN
  RETURN QUERY SELECT * FROM public.mark_quota_usage_attempted(p_key);
  UPDATE public.quota_usage_reservations r
  SET journaled_provider_start = TRUE
  WHERE r.idempotency_key = p_key AND r.status = 'attempted'
    AND r.resource IN ('text_tokens', 'vision_tokens', 'video_tokens');
END;
$mark_journaled_provider_quota_attempted$;

CREATE OR REPLACE FUNCTION public.recover_unstarted_provider_quota(p_key TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $recover_unstarted_provider_quota$
DECLARE
  v_identity RECORD;
  v_reservation public.quota_usage_reservations%ROWTYPE;
BEGIN
  SELECT r.guild_id, r.usage_date, r.resource INTO v_identity
  FROM public.quota_usage_reservations r WHERE r.idempotency_key = p_key;
  IF NOT FOUND THEN RETURN TRUE; END IF;
  IF v_identity.resource = 'images' THEN
    RETURN public.recover_unstarted_image_quota(p_key);
  END IF;
  IF v_identity.resource NOT IN ('text_tokens', 'vision_tokens', 'video_tokens')
  THEN RETURN FALSE; END IF;

  PERFORM 1 FROM public.guild_daily_usage gdu
  WHERE gdu.guild_id = v_identity.guild_id AND gdu.usage_date = v_identity.usage_date
  FOR UPDATE;

  SELECT r.* INTO v_reservation FROM public.quota_usage_reservations r
  WHERE r.idempotency_key = p_key FOR UPDATE;
  IF NOT FOUND OR v_reservation.status = 'released' THEN RETURN TRUE; END IF;
  IF v_reservation.status = 'committed' OR v_reservation.reported_actual_amount IS NOT NULL
     OR (v_reservation.status = 'attempted' AND NOT v_reservation.journaled_provider_start)
  THEN RETURN FALSE; END IF;

  UPDATE public.quota_usage_reservations r
  SET status = 'released', reason = 'provider_start_cancelled', attempted_at = NULL,
      finalized_at = NOW(), updated_at = NOW()
  WHERE r.idempotency_key = p_key;
  RETURN TRUE;
END;
$recover_unstarted_provider_quota$;

REVOKE EXECUTE ON FUNCTION public.mark_journaled_provider_quota_attempted(TEXT),
  public.recover_unstarted_provider_quota(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_journaled_provider_quota_attempted(TEXT),
  public.recover_unstarted_provider_quota(TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.settle_expired_quota_reservations_scope(
  p_guild_id TEXT,
  p_usage_date DATE,
  p_resource TEXT,
  p_limit INTEGER DEFAULT 1000
) RETURNS TABLE(
  processed INTEGER,
  committed INTEGER,
  released INTEGER,
  failed INTEGER
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $settle_expired_quota_reservations_scope$
DECLARE
  v_candidate RECORD;
  v_lifecycle RECORD;
  v_processed INTEGER := 0;
  v_committed INTEGER := 0;
  v_released INTEGER := 0;
  v_failed INTEGER := 0;
BEGIN
  IF p_guild_id IS NULL
     OR p_guild_id IS DISTINCT FROM btrim(p_guild_id)
     OR char_length(btrim(p_guild_id)) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'guild id must be trimmed and contain between 1 and 128 characters'
      USING ERRCODE = '22023';
  END IF;

  IF p_usage_date IS NULL THEN
    RAISE EXCEPTION 'usage date is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_resource IS NULL OR p_resource NOT IN (
    'text_tokens', 'images', 'voice_minutes', 'vision_tokens', 'video_tokens'
  ) THEN
    RAISE EXCEPTION 'unsupported quota resource'
      USING ERRCODE = '22023';
  END IF;

  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'reconciliation limit must be between 1 and 1000'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.guild_daily_usage (guild_id, usage_date)
  VALUES (p_guild_id, p_usage_date)
  ON CONFLICT ON CONSTRAINT guild_daily_usage_pkey DO NOTHING;

  -- The guild aggregate is the canonical capacity mutex. Nested lifecycle
  -- calls take this same lock before any user row, so lock order is uniform.
  PERFORM 1
  FROM public.guild_daily_usage gdu
  WHERE gdu.guild_id = p_guild_id
    AND gdu.usage_date = p_usage_date
  FOR UPDATE;

  FOR v_candidate IN
    SELECT r.idempotency_key, r.status, r.reserved_amount, r.reported_actual_amount
    FROM public.quota_usage_reservations r
    WHERE r.guild_id = p_guild_id
      AND r.usage_date = p_usage_date
      AND r.resource = p_resource
      AND r.status IN ('reserved', 'attempted')
      AND r.expires_at <= NOW()
      AND (r.status = 'reserved' OR r.resource <> 'images'
           OR r.reported_actual_amount IS NOT NULL)
      AND (r.status = 'reserved' OR (r.resource <> 'voice_minutes' AND NOT r.journaled_provider_start)
           OR r.reported_actual_amount IS NOT NULL)
    ORDER BY r.user_id, r.idempotency_key
    LIMIT p_limit
  LOOP
    v_processed := v_processed + 1;
    BEGIN
      IF v_candidate.status = 'reserved' THEN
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
          COALESCE(v_candidate.reported_actual_amount, v_candidate.reserved_amount)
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
$settle_expired_quota_reservations_scope$;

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
