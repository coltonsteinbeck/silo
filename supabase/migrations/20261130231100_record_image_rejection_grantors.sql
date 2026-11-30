-- Capture the direct image rejection grant independently from the older receipts.
DO $record_image_rejection_grantors$
DECLARE
  phase TEXT := current_setting('silo.quota_acl_capture', TRUE);
  target CONSTANT TEXT := 'public.release_rejected_image_quota_usage(text,text,text,integer,text,text)';
BEGIN
  IF phase = 'image-before' THEN
    CREATE TEMP TABLE previous_image_rejection_grants ON COMMIT DROP AS
    SELECT acl.grantee, acl.grantor
    FROM pg_proc routine
    CROSS JOIN LATERAL aclexplode(COALESCE(routine.proacl, acldefault('f', routine.proowner))) acl
    WHERE routine.oid = to_regprocedure(target) AND acl.privilege_type = 'EXECUTE';
  ELSIF phase = 'image-after' THEN
    INSERT INTO app_private.voice_provider_quota_acl_grantors
      (grant_group, grant_target, grantee_id, grantee_name, grantor_id, grantor_name)
    SELECT 'provider', target, grantee.oid, grantee.rolname, grantor.oid, grantor.rolname
    FROM pg_proc routine
    CROSS JOIN LATERAL aclexplode(COALESCE(routine.proacl, acldefault('f', routine.proowner))) acl
    JOIN pg_roles grantee ON grantee.oid = acl.grantee
    JOIN pg_roles grantor ON grantor.oid = acl.grantor
    WHERE routine.oid = to_regprocedure(target) AND acl.privilege_type = 'EXECUTE'
      AND NOT EXISTS (
        SELECT 1 FROM pg_temp.previous_image_rejection_grants old
        WHERE old.grantee = acl.grantee AND old.grantor = acl.grantor
      )
    ON CONFLICT DO NOTHING;
    DROP TABLE pg_temp.previous_image_rejection_grants;
  END IF;
END;
$record_image_rejection_grantors$;

-- Keep the exact receipts through application rollback. During schema
-- rollback, verify their provenance before revoking migration-added grants.
