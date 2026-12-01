-- Extend identity and recovery access to roles already authorized to settle quota.
-- For rollback, revoke the recorded SELECT/EXECUTE grants from the surviving
-- role OIDs, drop the added policies and receipt table, and delete the ledger
-- entry in one transaction. Keep the service_role grant and singleton UUID.
CREATE TABLE IF NOT EXISTS app_private.voice_quota_acl_receipts (
  role_id OID NOT NULL,
  privilege_name TEXT NOT NULL CHECK (privilege_name IN ('identity_select', 'recovery_execute')),
  PRIMARY KEY (role_id, privilege_name)
);
ALTER TABLE app_private.voice_quota_acl_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app_private.voice_quota_acl_receipts FROM PUBLIC;

-- The same explicit backend privileges qualify the role for reservation RLS.
-- Table ACLs still govern each operation. Public API roles never qualify.
DROP POLICY IF EXISTS quota_backend_read ON public.quota_usage_reservations;
CREATE POLICY quota_backend_read ON public.quota_usage_reservations
  FOR SELECT USING (
    current_user NOT IN ('anon', 'authenticated', 'authenticator')
    AND has_table_privilege(current_user, 'public.quota_usage_reservations', 'SELECT')
    AND has_table_privilege(current_user, 'public.quota_usage_reservations', 'UPDATE')
    AND has_function_privilege(current_user, 'public.commit_quota_usage(text,integer)', 'EXECUTE')
  );
DROP POLICY IF EXISTS quota_backend_update ON public.quota_usage_reservations;
CREATE POLICY quota_backend_update ON public.quota_usage_reservations
  FOR UPDATE USING (
    current_user NOT IN ('anon', 'authenticated', 'authenticator')
    AND has_table_privilege(current_user, 'public.quota_usage_reservations', 'SELECT')
    AND has_table_privilege(current_user, 'public.quota_usage_reservations', 'UPDATE')
    AND has_function_privilege(current_user, 'public.commit_quota_usage(text,integer)', 'EXECUTE')
  );
DROP POLICY IF EXISTS voice_quota_existing_backend_read ON public.voice_quota_database_identity;
CREATE POLICY voice_quota_existing_backend_read ON public.voice_quota_database_identity
  FOR SELECT USING (
    singleton AND current_user NOT IN ('anon', 'authenticated', 'authenticator')
    AND has_table_privilege(current_user, 'public.quota_usage_reservations', 'SELECT')
    AND has_table_privilege(current_user, 'public.quota_usage_reservations', 'UPDATE')
    AND has_function_privilege(current_user, 'public.commit_quota_usage(text,integer)', 'EXECUTE')
  );

DO $quota_identity_acl$
DECLARE
  v_role NAME;
  v_backend RECORD;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM (
      SELECT COALESCE(relacl, acldefault('r', relowner)) AS privileges
      FROM pg_class WHERE oid = 'public.voice_quota_database_identity'::regclass
      UNION ALL
      SELECT attacl FROM pg_attribute
      WHERE attrelid = 'public.voice_quota_database_identity'::regclass AND attacl IS NOT NULL
    ) existing_acl
    CROSS JOIN LATERAL aclexplode(existing_acl.privileges) grant_acl
    WHERE grant_acl.grantee = 0
  ) THEN
    RAISE EXCEPTION 'Unexpected PUBLIC access to the quota journal identity';
  END IF;
  FOR v_backend IN
    SELECT oid, rolname FROM pg_roles
    WHERE rolname NOT IN ('anon', 'authenticated', 'authenticator')
      AND has_table_privilege(oid, 'public.quota_usage_reservations', 'SELECT')
      AND has_table_privilege(oid, 'public.quota_usage_reservations', 'UPDATE')
      AND has_function_privilege(oid, 'public.commit_quota_usage(text,integer)', 'EXECUTE')
  LOOP
    IF NOT has_table_privilege(v_backend.oid, 'public.voice_quota_database_identity', 'SELECT') THEN
      EXECUTE format('GRANT SELECT ON TABLE public.voice_quota_database_identity TO %I', v_backend.rolname);
      INSERT INTO app_private.voice_quota_acl_receipts VALUES (v_backend.oid, 'identity_select')
        ON CONFLICT DO NOTHING;
    END IF;
    IF NOT has_function_privilege(v_backend.oid, 'public.recover_voice_quota_start(text,integer)', 'EXECUTE') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.recover_voice_quota_start(text, integer) TO %I', v_backend.rolname);
      INSERT INTO app_private.voice_quota_acl_receipts VALUES (v_backend.oid, 'recovery_execute')
        ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;

  FOR v_role IN SELECT rolname FROM pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'authenticator')
  LOOP
    IF has_table_privilege(v_role, 'public.voice_quota_database_identity',
         'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege(v_role, 'public.voice_quota_database_identity',
         'SELECT, INSERT, UPDATE, REFERENCES')
       OR has_function_privilege(v_role, 'public.recover_voice_quota_start(text,integer)', 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected API access to the quota journal identity';
    END IF;
  END LOOP;
END;
$quota_identity_acl$;
