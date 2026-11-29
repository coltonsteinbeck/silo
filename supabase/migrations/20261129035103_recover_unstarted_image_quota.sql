-- The image journal writes a start before the attempt transition and removes
-- it before dispatch. Recovery is safe only for those durable start entries.
-- To revert a committed migration, stop image admission and drain the image
-- journal, preserving any unsettled entries. Roll back the provider recovery
-- wrapper from 20261129164803 first. Keep this helper while that wrapper is
-- installed so image starts can still replay. Then run:
-- BEGIN;
-- DROP FUNCTION public.recover_unstarted_image_quota(TEXT);
-- DELETE FROM public.schema_migrations WHERE filename = '20261129035103_recover_unstarted_image_quota.sql';
-- COMMIT;
CREATE FUNCTION public.recover_unstarted_image_quota(p_key TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $recover_unstarted_image_quota$
DECLARE
  v_guild_id TEXT;
  v_usage_date DATE;
  v_reservation public.quota_usage_reservations%ROWTYPE;
BEGIN
  SELECT r.guild_id, r.usage_date INTO v_guild_id, v_usage_date
  FROM public.quota_usage_reservations r
  WHERE r.idempotency_key = p_key AND r.resource = 'images';

  IF NOT FOUND THEN RETURN FALSE; END IF;

  PERFORM 1 FROM public.guild_daily_usage gdu
  WHERE gdu.guild_id = v_guild_id AND gdu.usage_date = v_usage_date
  FOR UPDATE;

  SELECT r.* INTO v_reservation
  FROM public.quota_usage_reservations r
  WHERE r.idempotency_key = p_key AND r.resource = 'images'
  FOR UPDATE;

  IF NOT FOUND THEN RETURN FALSE; END IF;
  IF v_reservation.status IN ('committed', 'released') THEN RETURN TRUE; END IF;
  IF v_reservation.reported_actual_amount IS NOT NULL OR v_reservation.actual_amount IS NOT NULL
  THEN RETURN FALSE; END IF;

  UPDATE public.quota_usage_reservations r
  SET status = 'released', reason = 'image_start_cancelled', attempted_at = NULL,
      finalized_at = NOW(), updated_at = NOW()
  WHERE r.idempotency_key = p_key;
  RETURN TRUE;
END;
$recover_unstarted_image_quota$;

REVOKE EXECUTE ON FUNCTION public.recover_unstarted_image_quota(TEXT)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_unstarted_image_quota(TEXT) TO service_role;
