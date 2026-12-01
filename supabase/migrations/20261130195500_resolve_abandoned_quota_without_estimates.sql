-- Operators use this only after stopping the journal writers and verifying
-- that the expired attempt was abandoned without a terminal measurement.
CREATE OR REPLACE FUNCTION app_private.release_abandoned_quota_usage(p_key TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $release_abandoned_quota$
DECLARE
  v_identity RECORD;
BEGIN
  SELECT r.guild_id, r.usage_date INTO v_identity
  FROM public.quota_usage_reservations r
  WHERE r.idempotency_key = p_key
    AND (r.resource IN ('voice_minutes', 'images') OR r.journaled_provider_start);
  IF NOT FOUND THEN RETURN FALSE; END IF;

  INSERT INTO public.guild_daily_usage (guild_id, usage_date)
  VALUES (v_identity.guild_id, v_identity.usage_date)
  ON CONFLICT ON CONSTRAINT guild_daily_usage_pkey DO NOTHING;
  PERFORM 1 FROM public.guild_daily_usage
  WHERE guild_id = v_identity.guild_id AND usage_date = v_identity.usage_date FOR UPDATE;

  UPDATE public.quota_usage_reservations
  SET status = 'released', reason = 'confirmed_abandoned_unmeasured', attempted_at = NULL,
      finalized_at = NOW(), updated_at = NOW()
  WHERE idempotency_key = p_key AND status = 'attempted'
    AND reported_actual_amount IS NULL AND actual_amount IS NULL AND expires_at <= NOW()
    AND (resource IN ('voice_minutes', 'images') OR journaled_provider_start);
  IF FOUND THEN RETURN TRUE; END IF;

  RETURN EXISTS (
    SELECT 1 FROM public.quota_usage_reservations
    WHERE idempotency_key = p_key AND status = 'released'
      AND reason = 'confirmed_abandoned_unmeasured'
  );
END;
$release_abandoned_quota$;

REVOKE ALL ON FUNCTION app_private.release_abandoned_quota_usage(TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
DO $abandoned_quota_acl$
BEGIN
  IF to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION app_private.release_abandoned_quota_usage(TEXT) FROM authenticator;
  END IF;
END;
$abandoned_quota_acl$;

-- DOWN MIGRATION (schema rollback only)
-- DROP FUNCTION IF EXISTS app_private.release_abandoned_quota_usage(TEXT);
