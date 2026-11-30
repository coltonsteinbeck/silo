-- Record only grants added here. See docs/QUOTA_RECOVERY.md for restoring
-- or revoking these grants without touching independently provisioned access.
ALTER TABLE app_private.provider_quota_acl_receipts
  ADD COLUMN IF NOT EXISTS role_name NAME;

DO $image_rejection_acl$
DECLARE
  backend RECORD;
  routine CONSTANT REGPROCEDURE :=
    'public.release_rejected_image_quota_usage(text,text,text,integer,text,text)'::regprocedure;
BEGIN
  FOR backend IN
    SELECT oid, rolname FROM pg_roles
    WHERE rolname NOT IN ('anon', 'authenticated', 'authenticator')
      AND has_table_privilege(oid, 'public.quota_usage_reservations', 'SELECT')
      AND has_table_privilege(oid, 'public.quota_usage_reservations', 'UPDATE')
      AND has_function_privilege(oid, 'public.mark_quota_usage_attempted(text)', 'EXECUTE')
      AND has_function_privilege(oid, 'public.release_quota_usage(text,text)', 'EXECUTE')
      AND NOT has_function_privilege(oid, routine, 'EXECUTE')
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', routine, backend.rolname);
    INSERT INTO app_private.provider_quota_acl_receipts (role_id, routine_id, role_name)
    VALUES (backend.oid, routine, backend.rolname)
    ON CONFLICT DO NOTHING;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'authenticator')
      AND has_function_privilege(oid, routine, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'Unexpected API access to image rejection recovery';
  END IF;
END;
$image_rejection_acl$;
