-- The image journal writes a start before the attempt transition and removes
-- it before dispatch. Recovery is safe only for those durable start entries.
-- To revert a committed migration, stop image admission and drain the image
-- journal, preserving any unsettled entries. Roll back the provider recovery
-- wrapper from 20261129164803 first. Keep this helper while that wrapper is
-- installed so image starts can still replay. Then run:
-- BEGIN;
-- DROP FUNCTION public.recover_unstarted_image_quota(TEXT);
-- Remove this migration from every applicable ledger as described in
-- docs/QUOTA_RECOVERY.md before committing. Keep the function and its
-- ledger entries for an application-only rollback.
-- COMMIT;
DO $guard$
DECLARE
  v_existing regprocedure := pg_catalog.to_regprocedure('public.recover_unstarted_image_quota(text)');
  v_source TEXT := $recover_unstarted_image_quota$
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
BEGIN
  IF v_existing IS NULL THEN
    EXECUTE pg_catalog.format(
      'CREATE FUNCTION public.recover_unstarted_image_quota(p_key TEXT)
       RETURNS BOOLEAN LANGUAGE plpgsql SECURITY INVOKER
       SET search_path = pg_catalog, public AS %L',
      v_source
    );
  ELSIF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE p.oid = v_existing
      AND p.prosrc = v_source
      AND p.proargnames = ARRAY['p_key']
      AND p.proallargtypes IS NULL
      AND p.pronargdefaults = 0
      AND p.prokind = 'f' AND p.prorettype = 'boolean'::regtype AND NOT p.proretset
      AND l.lanname = 'plpgsql' AND NOT p.prosecdef AND NOT p.proisstrict
      AND p.provolatile = 'v' AND p.proparallel = 'u'
      AND p.proconfig = ARRAY['search_path=pg_catalog, public']
  ) THEN
    RAISE EXCEPTION 'Incompatible definition of public.recover_unstarted_image_quota(text)';
  END IF;
END;
$guard$;

REVOKE EXECUTE ON FUNCTION public.recover_unstarted_image_quota(TEXT)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_unstarted_image_quota(TEXT) TO service_role;
