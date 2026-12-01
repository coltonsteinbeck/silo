-- Keep this recovery check for application-only rollback. For a schema
-- downgrade, first stop admission and fully account for every journal entry.
-- Restore only recover_unstarted_provider_quota from
-- 20261129164803_guard_journaled_provider_quota_attempts.sql and update
-- the applicable migration ledgers. See docs/QUOTA_RECOVERY.md.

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
  -- A scoped backend cannot distinguish an absent reservation from a hidden
  -- one. Keep the durable journal entry until recovery can be confirmed.
  IF NOT FOUND THEN RETURN FALSE; END IF;
  IF v_identity.resource = 'images' THEN
    IF NOT public.recover_unstarted_image_quota(p_key) THEN RETURN FALSE; END IF;
    RETURN EXISTS (
      SELECT 1 FROM public.quota_usage_reservations r
      WHERE r.idempotency_key = p_key AND r.status IN ('released', 'committed')
    );
  END IF;
  IF v_identity.resource NOT IN ('text_tokens', 'vision_tokens', 'video_tokens')
  THEN RETURN FALSE; END IF;

  PERFORM 1 FROM public.guild_daily_usage gdu
  WHERE gdu.guild_id = v_identity.guild_id AND gdu.usage_date = v_identity.usage_date
  FOR UPDATE;

  SELECT r.* INTO v_reservation FROM public.quota_usage_reservations r
  WHERE r.idempotency_key = p_key FOR UPDATE;
  IF NOT FOUND THEN RETURN FALSE; END IF;
  IF v_reservation.status = 'released' THEN RETURN TRUE; END IF;
  IF v_reservation.status = 'committed' OR v_reservation.reported_actual_amount IS NOT NULL
     OR (v_reservation.status = 'attempted' AND NOT v_reservation.journaled_provider_start)
  THEN RETURN FALSE; END IF;

  UPDATE public.quota_usage_reservations r
  SET status = 'released', reason = 'provider_start_cancelled', attempted_at = NULL,
      finalized_at = NOW(), updated_at = NOW()
  WHERE r.idempotency_key = p_key;
  RETURN FOUND;
END;
$recover_unstarted_provider_quota$;
