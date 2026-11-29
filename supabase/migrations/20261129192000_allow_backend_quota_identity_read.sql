-- Extend the read-only identity grant to roles already authorized to settle quota.
-- A new backend role provisioned later needs SELECT on this table as part of setup.
-- Roll back by revoking the added grants and dropping this policy before
-- removing this migration's ledger entry. Keep the singleton UUID.
DROP POLICY IF EXISTS voice_quota_existing_backend_read ON public.voice_quota_database_identity;
CREATE POLICY voice_quota_existing_backend_read ON public.voice_quota_database_identity
  FOR SELECT USING (singleton AND current_user NOT IN ('anon', 'authenticated', 'authenticator'));

REVOKE ALL ON TABLE public.voice_quota_database_identity FROM PUBLIC;

DO $quota_identity_acl$
DECLARE
  v_role NAME;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_roles
    WHERE rolname NOT IN ('anon', 'authenticated', 'authenticator')
      AND has_table_privilege(oid, 'public.quota_usage_reservations', 'SELECT')
      AND has_table_privilege(oid, 'public.quota_usage_reservations', 'UPDATE')
      AND has_function_privilege(oid, 'public.commit_quota_usage(text,integer)', 'EXECUTE')
      AND NOT has_table_privilege(oid, 'public.voice_quota_database_identity', 'SELECT')
  LOOP
    EXECUTE format('GRANT SELECT ON TABLE public.voice_quota_database_identity TO %I', v_role);
  END LOOP;

  FOR v_role IN SELECT rolname FROM pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'authenticator')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.voice_quota_database_identity FROM %I', v_role);
    IF has_table_privilege(v_role, 'public.voice_quota_database_identity', 'SELECT')
       OR has_any_column_privilege(v_role, 'public.voice_quota_database_identity', 'SELECT') THEN
      RAISE EXCEPTION 'Unexpected API access to the quota journal identity';
    END IF;
  END LOOP;
END;
$quota_identity_acl$;
