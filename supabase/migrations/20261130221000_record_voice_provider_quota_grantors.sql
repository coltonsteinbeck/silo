-- Track grantors without rewriting legacy ACL receipts or inferring their provenance.
CREATE TABLE IF NOT EXISTS app_private.voice_provider_quota_acl_grantors (
  grant_group TEXT NOT NULL CHECK (grant_group IN ('voice', 'provider')),
  grant_target TEXT NOT NULL,
  grantee_id OID NOT NULL,
  grantee_name NAME NOT NULL,
  grantor_id OID NOT NULL,
  grantor_name NAME NOT NULL,
  PRIMARY KEY (grant_group, grant_target, grantee_id, grantee_name, grantor_id, grantor_name)
);

ALTER TABLE app_private.voice_provider_quota_acl_grantors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app_private.voice_provider_quota_acl_grantors
  FROM PUBLIC, anon, authenticated, service_role;

DO $record_voice_provider_acl_grantors$
DECLARE
  phase TEXT := current_setting('silo.quota_acl_capture', TRUE);
  target_group TEXT := split_part(phase, '-', 1);
BEGIN
  IF to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON TABLE app_private.voice_provider_quota_acl_grantors FROM authenticator;
  END IF;

  IF phase IN ('voice-before', 'provider-before') THEN
    CREATE TEMP VIEW quota_direct_voice_provider_grants AS
    SELECT 'voice'::text AS grant_group, 'public.voice_quota_database_identity'::text AS grant_target,
      acl.grantee, acl.grantor
    FROM pg_class relation
    CROSS JOIN LATERAL aclexplode(COALESCE(relation.relacl, acldefault('r', relation.relowner))) acl
    WHERE relation.oid = to_regclass('public.voice_quota_database_identity')
      AND acl.privilege_type = 'SELECT'
    UNION ALL
    SELECT targets.grant_group, targets.grant_target, acl.grantee, acl.grantor
    FROM (VALUES
      ('voice', 'public.recover_voice_quota_start(text,integer)'),
      ('provider', 'public.mark_journaled_provider_quota_attempted(text)'),
      ('provider', 'public.recover_unstarted_provider_quota(text)'),
      ('provider', 'public.recover_unstarted_image_quota(text)')
    ) AS targets(grant_group, grant_target)
    JOIN pg_proc routine ON routine.oid = to_regprocedure(targets.grant_target)
    CROSS JOIN LATERAL aclexplode(COALESCE(routine.proacl, acldefault('f', routine.proowner))) acl
    WHERE acl.privilege_type = 'EXECUTE';

    CREATE TEMP TABLE previous_voice_provider_direct_grants ON COMMIT DROP AS
    SELECT * FROM pg_temp.quota_direct_voice_provider_grants WHERE grant_group = target_group;
  ELSIF phase IN ('voice-after', 'provider-after') THEN
    INSERT INTO app_private.voice_provider_quota_acl_grantors
      (grant_group, grant_target, grantee_id, grantee_name, grantor_id, grantor_name)
    SELECT current_acl.grant_group, current_acl.grant_target, grantee.oid, grantee.rolname,
      grantor.oid, grantor.rolname
    FROM pg_temp.quota_direct_voice_provider_grants current_acl
    JOIN pg_roles grantee ON grantee.oid = current_acl.grantee
    JOIN pg_roles grantor ON grantor.oid = current_acl.grantor
    WHERE current_acl.grant_group = target_group
      AND NOT EXISTS (
        SELECT 1 FROM pg_temp.previous_voice_provider_direct_grants old_acl
        WHERE old_acl.grant_target = current_acl.grant_target
          AND old_acl.grantee = current_acl.grantee AND old_acl.grantor = current_acl.grantor
      )
    ON CONFLICT DO NOTHING;
    DROP VIEW pg_temp.quota_direct_voice_provider_grants;
    DROP TABLE pg_temp.previous_voice_provider_direct_grants;
  END IF;
END;
$record_voice_provider_acl_grantors$;

-- Archive these receipts before removing the table and its ledger entry.
