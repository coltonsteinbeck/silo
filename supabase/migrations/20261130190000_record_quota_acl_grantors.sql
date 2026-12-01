-- A direct privilege can be granted independently by different roles.
-- A zero grantor identifies a legacy receipt with unknown provenance.
CREATE TABLE IF NOT EXISTS app_private.quota_schema_usage_acl_receipts (
  role_id OID NOT NULL,
  role_name NAME NOT NULL,
  grantor_id OID NOT NULL DEFAULT 0,
  grantor_name NAME,
  PRIMARY KEY (role_id, role_name, grantor_id)
);

CREATE TABLE IF NOT EXISTS app_private.image_receipt_acl_receipts (
  role_id OID NOT NULL,
  role_name NAME NOT NULL,
  column_name NAME NOT NULL CHECK (column_name IN ('idempotency_key', 'reservation_created_at')),
  grantor_id OID NOT NULL DEFAULT 0,
  grantor_name NAME,
  PRIMARY KEY (role_id, role_name, column_name, grantor_id)
);

ALTER TABLE app_private.quota_schema_usage_acl_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_private.image_receipt_acl_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app_private.quota_schema_usage_acl_receipts,
  app_private.image_receipt_acl_receipts FROM PUBLIC, anon, authenticated;

DO $quota_acl_grantor_provenance$
DECLARE
  phase TEXT := current_setting('silo.quota_acl_capture', TRUE);
BEGIN
  IF to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON TABLE app_private.quota_schema_usage_acl_receipts,
      app_private.image_receipt_acl_receipts FROM authenticator;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute WHERE attname = 'grantor_id' AND NOT attisdropped
      AND attrelid = 'app_private.quota_schema_usage_acl_receipts'::regclass
  ) THEN
    ALTER TABLE app_private.quota_schema_usage_acl_receipts
      ADD COLUMN grantor_id OID NOT NULL DEFAULT 0, ADD COLUMN grantor_name NAME,
      DROP CONSTRAINT quota_schema_usage_acl_receipts_pkey,
      ADD PRIMARY KEY (role_id, role_name, grantor_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute WHERE attname = 'grantor_id' AND NOT attisdropped
      AND attrelid = 'app_private.image_receipt_acl_receipts'::regclass
  ) THEN
    ALTER TABLE app_private.image_receipt_acl_receipts
      ADD COLUMN grantor_id OID NOT NULL DEFAULT 0, ADD COLUMN grantor_name NAME,
      DROP CONSTRAINT image_receipt_acl_receipts_pkey,
      ADD PRIMARY KEY (role_id, role_name, column_name, grantor_id);
  END IF;

  IF phase = 'schema-before' THEN
    CREATE TEMP TABLE previous_quota_schema_acl ON COMMIT DROP AS
    SELECT acl.grantee, acl.grantor
    FROM pg_namespace ns
    CROSS JOIN LATERAL aclexplode(COALESCE(ns.nspacl, acldefault('n', ns.nspowner))) acl
    WHERE ns.nspname = 'app_private' AND acl.privilege_type = 'USAGE';
  ELSIF phase = 'schema-after' THEN
    INSERT INTO app_private.quota_schema_usage_acl_receipts
      (role_id, role_name, grantor_id, grantor_name)
    SELECT grantee.oid, grantee.rolname, grantor.oid, grantor.rolname
    FROM pg_namespace ns
    CROSS JOIN LATERAL aclexplode(COALESCE(ns.nspacl, acldefault('n', ns.nspowner))) acl
    JOIN pg_roles grantee ON grantee.oid = acl.grantee
    JOIN pg_roles grantor ON grantor.oid = acl.grantor
    WHERE ns.nspname = 'app_private' AND acl.privilege_type = 'USAGE'
      AND NOT EXISTS (
        SELECT 1 FROM pg_temp.previous_quota_schema_acl old
        WHERE old.grantee = acl.grantee AND old.grantor = acl.grantor
      )
    ON CONFLICT DO NOTHING;
  ELSIF phase = 'receipt-before' THEN
    CREATE TEMP TABLE previous_quota_receipt_acl ON COMMIT DROP AS
    SELECT acl.grantee, acl.grantor, column_acl.attname AS column_name
    FROM pg_attribute column_acl
    CROSS JOIN LATERAL aclexplode(column_acl.attacl) acl
    WHERE column_acl.attrelid = 'app_private.image_rejection_reason_rewrite_receipts'::regclass
      AND column_acl.attname IN ('idempotency_key', 'reservation_created_at')
      AND acl.privilege_type = 'SELECT';
  ELSIF phase = 'receipt-after' THEN
    INSERT INTO app_private.image_receipt_acl_receipts
      (role_id, role_name, column_name, grantor_id, grantor_name)
    SELECT grantee.oid, grantee.rolname, column_acl.attname, grantor.oid, grantor.rolname
    FROM pg_attribute column_acl
    CROSS JOIN LATERAL aclexplode(column_acl.attacl) acl
    JOIN pg_roles grantee ON grantee.oid = acl.grantee
    JOIN pg_roles grantor ON grantor.oid = acl.grantor
    WHERE column_acl.attrelid = 'app_private.image_rejection_reason_rewrite_receipts'::regclass
      AND column_acl.attname IN ('idempotency_key', 'reservation_created_at')
      AND acl.privilege_type = 'SELECT'
      AND NOT EXISTS (
        SELECT 1 FROM pg_temp.previous_quota_receipt_acl old
        WHERE old.grantee = acl.grantee AND old.grantor = acl.grantor
          AND old.column_name = column_acl.attname
      )
    ON CONFLICT DO NOTHING;
  END IF;
END;
$quota_acl_grantor_provenance$;

-- DOWN MIGRATION (schema rollback only)
-- Archive both receipt tables before reverting their keys and grantor columns.
-- Verify which direct grants to retain and consolidate multiple receipts for
-- the same legacy key before restoring its original primary key.
