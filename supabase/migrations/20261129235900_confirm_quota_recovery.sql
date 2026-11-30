-- Downgrade after stopping quota admission and draining its journals.
-- Restore only release_quota_usage from 027_atomic_quota_reservations.sql
-- before dropping the receipt predicate and the two recovery functions.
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
