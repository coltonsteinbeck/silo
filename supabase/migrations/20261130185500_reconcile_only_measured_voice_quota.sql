-- Keep an authorized reservation pending while a terminal measurement can
-- still arrive. A zero start can be released once PostgreSQL confirms it.
CREATE OR REPLACE FUNCTION public.recover_voice_quota_start(p_key TEXT, p_fallback INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $recover_measured_voice_quota$
DECLARE
  v_guild_id TEXT;
  v_usage_date DATE;
  v_reservation public.quota_usage_reservations%ROWTYPE;
BEGIN
  SELECT r.guild_id, r.usage_date INTO v_guild_id, v_usage_date
  FROM public.quota_usage_reservations r
  WHERE r.idempotency_key = p_key AND r.resource = 'voice_minutes';
  IF NOT FOUND THEN RETURN FALSE; END IF;

  INSERT INTO public.guild_daily_usage (guild_id, usage_date)
  VALUES (v_guild_id, v_usage_date)
  ON CONFLICT ON CONSTRAINT guild_daily_usage_pkey DO NOTHING;

  PERFORM 1 FROM public.guild_daily_usage gdu
  WHERE gdu.guild_id = v_guild_id AND gdu.usage_date = v_usage_date
  FOR UPDATE;

  SELECT r.* INTO v_reservation
  FROM public.quota_usage_reservations r
  WHERE r.idempotency_key = p_key AND r.resource = 'voice_minutes'
  FOR UPDATE;
  IF NOT FOUND OR p_fallback IS NULL
    OR (p_fallback <> 0 AND p_fallback <> v_reservation.reserved_amount)
  THEN RETURN FALSE; END IF;

  IF v_reservation.status IN ('committed', 'released') THEN RETURN TRUE; END IF;

  IF p_fallback = 0 AND v_reservation.reported_actual_amount IS NULL THEN
    UPDATE public.quota_usage_reservations r
    SET status = 'released', reason = 'voice_start_cancelled', attempted_at = NULL,
        finalized_at = NOW(), updated_at = NOW()
    WHERE r.idempotency_key = p_key;
    RETURN TRUE;
  END IF;

  IF v_reservation.status <> 'attempted' OR v_reservation.reported_actual_amount IS NULL
  THEN RETURN FALSE; END IF;

  PERFORM public.commit_quota_usage(p_key, v_reservation.reported_actual_amount);
  RETURN TRUE;
END;
$recover_measured_voice_quota$;

-- DOWN MIGRATION (schema rollback only)
-- Account for pending voice starts before restoring the earlier guild-first
-- routine from 20261130145800_preserve_quota_recovery_lock_order.sql.
-- See docs/QUOTA_RECOVERY.md for matching ledger and routine requirements.
