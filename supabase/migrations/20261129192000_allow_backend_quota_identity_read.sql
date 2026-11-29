-- Extend identity and recovery access to roles already authorized to settle quota.
-- Before applying, retain the identity table and recovery routine ACLs.
-- For rollback, restore those ACLs and drop this policy in the same transaction
-- as removing this migration's ledger entry. Keep the singleton UUID.
DROP POLICY IF EXISTS voice_quota_existing_backend_read ON public.voice_quota_database_identity;
CREATE POLICY voice_quota_existing_backend_read ON public.voice_quota_database_identity
  FOR SELECT USING (
    singleton AND current_user NOT IN ('anon', 'authenticated', 'authenticator')
    AND has_table_privilege(current_user, 'public.quota_usage_reservations', 'SELECT')
    AND has_table_privilege(current_user, 'public.quota_usage_reservations', 'UPDATE')
    AND has_function_privilege(current_user, 'public.commit_quota_usage(text,integer)', 'EXECUTE')
  );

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
  LOOP
    IF NOT has_table_privilege(v_role, 'public.voice_quota_database_identity', 'SELECT') THEN
      EXECUTE format('GRANT SELECT ON TABLE public.voice_quota_database_identity TO %I', v_role);
    END IF;
    IF NOT has_function_privilege(v_role, 'public.recover_voice_quota_start(text,integer)', 'EXECUTE') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.recover_voice_quota_start(text, integer) TO %I', v_role);
    END IF;
  END LOOP;

  FOR v_role IN SELECT rolname FROM pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'authenticator')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.voice_quota_database_identity FROM %I', v_role);
    IF has_table_privilege(v_role, 'public.voice_quota_database_identity', 'SELECT')
       OR has_any_column_privilege(v_role, 'public.voice_quota_database_identity', 'SELECT')
       OR has_function_privilege(v_role, 'public.recover_voice_quota_start(text,integer)', 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected API access to the quota journal identity';
    END IF;
  END LOOP;
END;
$quota_identity_acl$;
