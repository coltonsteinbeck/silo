-- Preserve grantee names for new voice identity grants. Legacy OIDs remain
-- unverified after a logical restore until checked against an earlier role inventory.
DO $voice_quota_acl_provenance$
DECLARE
  phase TEXT := current_setting('silo.quota_acl_capture', TRUE);
BEGIN
  IF phase = 'voice-before' THEN
    CREATE TEMP TABLE previous_voice_quota_grants (
      role_id OID NOT NULL,
      privilege_name TEXT NOT NULL,
      PRIMARY KEY (role_id, privilege_name)
    ) ON COMMIT DROP;
    IF to_regclass('app_private.voice_quota_acl_receipts') IS NOT NULL THEN
      INSERT INTO pg_temp.previous_voice_quota_grants
      SELECT role_id, privilege_name FROM app_private.voice_quota_acl_receipts;
    END IF;
    RETURN;
  END IF;

  ALTER TABLE app_private.voice_quota_acl_receipts
    ADD COLUMN IF NOT EXISTS role_name NAME;

  IF phase = 'voice-after' THEN
    UPDATE app_private.voice_quota_acl_receipts receipt
    SET role_name = role.rolname
    FROM pg_roles role
    WHERE role.oid = receipt.role_id AND receipt.role_name IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM pg_temp.previous_voice_quota_grants old
        WHERE old.role_id = receipt.role_id AND old.privilege_name = receipt.privilege_name
      );
  END IF;
END;
$voice_quota_acl_provenance$;
