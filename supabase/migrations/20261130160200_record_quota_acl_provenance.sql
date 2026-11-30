-- The runners invoke this migration around the historical grant statements.
-- Applying it later initializes an empty ledger, since existing ACLs do not
-- identify which migration granted them.
CREATE TABLE IF NOT EXISTS app_private.quota_schema_usage_acl_receipts (
  role_id OID NOT NULL,
  role_name NAME NOT NULL,
  PRIMARY KEY (role_id, role_name)
);

ALTER TABLE app_private.quota_schema_usage_acl_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app_private.quota_schema_usage_acl_receipts FROM PUBLIC, anon, authenticated;

DO $quota_acl_provenance$
DECLARE
  phase TEXT := current_setting('silo.quota_acl_capture', TRUE);
BEGIN
  IF to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON TABLE app_private.quota_schema_usage_acl_receipts FROM authenticator;
  END IF;

  IF phase = 'schema-before' THEN
    CREATE TEMP TABLE previous_quota_schema_usage ON COMMIT DROP AS
    SELECT DISTINCT acl.grantee
    FROM pg_namespace ns
    CROSS JOIN LATERAL aclexplode(COALESCE(ns.nspacl, acldefault('n', ns.nspowner))) AS acl
    WHERE ns.nspname = 'app_private' AND acl.privilege_type = 'USAGE';
  ELSIF phase = 'schema-after' THEN
    INSERT INTO app_private.quota_schema_usage_acl_receipts (role_id, role_name)
    SELECT DISTINCT role.oid, role.rolname
    FROM pg_namespace ns
    CROSS JOIN LATERAL aclexplode(COALESCE(ns.nspacl, acldefault('n', ns.nspowner))) AS acl
    JOIN pg_roles role ON role.oid = acl.grantee
    WHERE ns.nspname = 'app_private' AND acl.privilege_type = 'USAGE'
      AND NOT EXISTS (SELECT 1 FROM pg_temp.previous_quota_schema_usage old WHERE old.grantee = role.oid)
    ON CONFLICT DO NOTHING;
  ELSIF phase = 'provider-before' THEN
    CREATE TEMP TABLE previous_provider_quota_grants (
      role_id OID NOT NULL,
      routine_id REGPROCEDURE NOT NULL,
      PRIMARY KEY (role_id, routine_id)
    ) ON COMMIT DROP;
    IF to_regclass('app_private.provider_quota_acl_receipts') IS NOT NULL THEN
      INSERT INTO pg_temp.previous_provider_quota_grants
      SELECT role_id, routine_id FROM app_private.provider_quota_acl_receipts;
    END IF;
  ELSIF phase = 'provider-after' THEN
    ALTER TABLE app_private.provider_quota_acl_receipts ADD COLUMN IF NOT EXISTS role_name NAME;
    UPDATE app_private.provider_quota_acl_receipts receipt
    SET role_name = role.rolname
    FROM pg_roles role
    WHERE role.oid = receipt.role_id AND receipt.role_name IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM pg_temp.previous_provider_quota_grants old
        WHERE old.role_id = receipt.role_id AND old.routine_id = receipt.routine_id
      );
  END IF;
END;
$quota_acl_provenance$;
