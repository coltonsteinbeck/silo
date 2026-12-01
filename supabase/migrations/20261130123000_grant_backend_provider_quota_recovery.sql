-- Remove grants recorded here only, using each surviving role OID and function
-- signature, before dropping the receipts and clearing applicable ledgers.
-- Application-only rollback keeps these grants. See docs/QUOTA_RECOVERY.md.
CREATE TABLE IF NOT EXISTS app_private.provider_quota_acl_receipts (
  role_id OID NOT NULL,
  routine_id REGPROCEDURE NOT NULL,
  PRIMARY KEY (role_id, routine_id)
);
ALTER TABLE app_private.provider_quota_acl_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app_private.provider_quota_acl_receipts FROM PUBLIC;

DO $provider_quota_acl$
DECLARE
  backend RECORD;
  routine REGPROCEDURE;
  routines CONSTANT REGPROCEDURE[] := ARRAY[
    'public.mark_journaled_provider_quota_attempted(text)'::regprocedure,
    'public.recover_unstarted_provider_quota(text)'::regprocedure,
    'public.recover_unstarted_image_quota(text)'::regprocedure
  ];
BEGIN
  FOR backend IN
    SELECT oid, rolname FROM pg_roles
    WHERE rolname NOT IN ('anon', 'authenticated', 'authenticator')
      AND has_table_privilege(oid, 'public.quota_usage_reservations', 'SELECT')
      AND has_table_privilege(oid, 'public.quota_usage_reservations', 'UPDATE')
      AND has_function_privilege(oid, 'public.mark_quota_usage_attempted(text)', 'EXECUTE')
      AND has_function_privilege(oid, 'public.release_quota_usage(text,text)', 'EXECUTE')
  LOOP
    FOREACH routine IN ARRAY routines
    LOOP
      IF NOT has_function_privilege(backend.oid, routine, 'EXECUTE') THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', routine, backend.rolname);
        INSERT INTO app_private.provider_quota_acl_receipts VALUES (backend.oid, routine)
          ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_roles AS api
    CROSS JOIN unnest(routines) AS routine_ids(routine_id)
    WHERE api.rolname IN ('anon', 'authenticated', 'authenticator')
      AND has_function_privilege(api.oid, routine_ids.routine_id, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'Unexpected API access to provider quota recovery';
  END IF;
END;
$provider_quota_acl$;
