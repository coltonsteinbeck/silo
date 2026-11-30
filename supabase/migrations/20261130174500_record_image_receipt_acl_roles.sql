-- The Silo runners call this before and after the historical receipt grants.
-- Existing grants cannot be attributed to a migration by inspecting today's ACL.
CREATE TABLE IF NOT EXISTS app_private.image_receipt_acl_receipts (
  role_id OID NOT NULL,
  role_name NAME NOT NULL,
  column_name NAME NOT NULL CHECK (column_name IN ('idempotency_key', 'reservation_created_at')),
  PRIMARY KEY (role_id, role_name, column_name)
);

ALTER TABLE app_private.image_receipt_acl_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app_private.image_receipt_acl_receipts FROM PUBLIC, anon, authenticated;

DO $image_receipt_acl_provenance$
DECLARE
  phase TEXT := current_setting('silo.quota_acl_capture', TRUE);
BEGIN
  IF to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON TABLE app_private.image_receipt_acl_receipts FROM authenticator;
  END IF;

  IF phase = 'receipt-before' THEN
    CREATE TEMP TABLE previous_image_receipt_acl ON COMMIT DROP AS
    SELECT acl.grantee AS role_id, column_acl.attname AS column_name
    FROM pg_attribute column_acl
    CROSS JOIN LATERAL aclexplode(column_acl.attacl) acl
    WHERE column_acl.attrelid = 'app_private.image_rejection_reason_rewrite_receipts'::regclass
      AND column_acl.attname IN ('idempotency_key', 'reservation_created_at')
      AND acl.privilege_type = 'SELECT';
  ELSIF phase = 'receipt-after' THEN
    INSERT INTO app_private.image_receipt_acl_receipts (role_id, role_name, column_name)
    SELECT DISTINCT role.oid, role.rolname, column_acl.attname
    FROM pg_attribute column_acl
    CROSS JOIN LATERAL aclexplode(column_acl.attacl) acl
    JOIN pg_roles role ON role.oid = acl.grantee
    WHERE column_acl.attrelid = 'app_private.image_rejection_reason_rewrite_receipts'::regclass
      AND column_acl.attname IN ('idempotency_key', 'reservation_created_at')
      AND acl.privilege_type = 'SELECT'
      AND NOT EXISTS (
        SELECT 1 FROM pg_temp.previous_image_receipt_acl old
        WHERE old.role_id = role.oid AND old.column_name = column_acl.attname
      )
    ON CONFLICT DO NOTHING;
  END IF;
END;
$image_receipt_acl_provenance$;

-- DOWN MIGRATION (schema rollback only)
-- Preserve the receipts before dropping this table. They identify which
-- column grants can be reversed when downgrading the receipt visibility repair.
-- DROP TABLE IF EXISTS app_private.image_receipt_acl_receipts;
