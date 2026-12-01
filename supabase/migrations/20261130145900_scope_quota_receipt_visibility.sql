-- Keep this access repair during application rollbacks. Its receipt policy
-- relies on the calling role's reservation permissions and row-level policies.
DROP POLICY IF EXISTS quota_receipt_visible_reservation
  ON app_private.image_rejection_reason_rewrite_receipts;
CREATE POLICY quota_receipt_visible_reservation
  ON app_private.image_rejection_reason_rewrite_receipts
  FOR SELECT USING (
    EXISTS (
      SELECT 1
      FROM public.quota_usage_reservations AS reservation
      WHERE reservation.idempotency_key = image_rejection_reason_rewrite_receipts.idempotency_key
        AND reservation.created_at = image_rejection_reason_rewrite_receipts.reservation_created_at
    )
  );

CREATE OR REPLACE FUNCTION app_private.has_legacy_image_release_receipt(
  p_key TEXT, p_created_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $receipt$
  SELECT EXISTS (
    SELECT 1 FROM app_private.image_rejection_reason_rewrite_receipts
    WHERE idempotency_key = p_key AND reservation_created_at = p_created_at
  );
$receipt$;

REVOKE ALL ON TABLE app_private.image_rejection_reason_rewrite_receipts
  FROM PUBLIC, anon, authenticated;
REVOKE SELECT (idempotency_key, reservation_created_at)
  ON TABLE app_private.image_rejection_reason_rewrite_receipts
  FROM PUBLIC, anon, authenticated;

DO $quota_receipt_grants$
DECLARE
  v_role NAME;
BEGIN
  IF to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON TABLE app_private.image_rejection_reason_rewrite_receipts FROM authenticator;
    REVOKE SELECT (idempotency_key, reservation_created_at)
      ON TABLE app_private.image_rejection_reason_rewrite_receipts FROM authenticator;
  END IF;

  FOR v_role IN
    SELECT DISTINCT r.rolname
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(p.proacl) a
    JOIN pg_roles r ON r.oid = a.grantee
    WHERE p.oid = 'app_private.has_legacy_image_release_receipt(text,timestamptz)'::regprocedure
      AND a.privilege_type = 'EXECUTE'
      AND r.rolname NOT IN ('anon', 'authenticated', 'authenticator')
  LOOP
    EXECUTE format(
      'GRANT SELECT (idempotency_key, reservation_created_at)
       ON TABLE app_private.image_rejection_reason_rewrite_receipts TO %I',
      v_role
    );
  END LOOP;
END;
$quota_receipt_grants$;
