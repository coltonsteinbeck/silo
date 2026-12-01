-- Install enforcement before rewriting historical rows in the validation migration.
-- Normalize the expected expressions without changing installed checks.
CREATE TEMP TABLE expected_quota_checks (LIKE public.quota_usage_reservations) ON COMMIT DROP;
ALTER TABLE pg_temp.expected_quota_checks
  ADD CONSTRAINT quota_rejection_reason_requires_evidence CHECK (
    reason IS DISTINCT FROM 'provider_model_not_found' OR rejection_request_id IS NOT NULL
  );

DO $preserve_checks$
DECLARE
  v_target RECORD;
  v_installed TEXT;
BEGIN
  FOR v_target IN
    SELECT conname, pg_get_expr(conbin, conrelid) AS expression,
           pg_get_constraintdef(oid) AS definition
    FROM pg_constraint
    WHERE conrelid = 'pg_temp.expected_quota_checks'::regclass
      AND contype = 'c' AND conname <> 'legacy_attempt_shape'
  LOOP
    SELECT pg_get_expr(conbin, conrelid) INTO v_installed
    FROM pg_constraint
    WHERE conrelid = 'public.quota_usage_reservations'::regclass
      AND conname = v_target.conname;
    IF v_installed = v_target.expression THEN
      CONTINUE;
    END IF;
    IF v_installed IS NOT NULL THEN
      RAISE EXCEPTION 'Incompatible quota constraint %', v_target.conname;
    END IF;
    EXECUTE format('ALTER TABLE public.quota_usage_reservations ADD CONSTRAINT %I %s NOT VALID',
      v_target.conname, v_target.definition);
  END LOOP;
END;
$preserve_checks$;

DROP TABLE pg_temp.expected_quota_checks;

-- To revert the guard, drop this constraint and delete this migration's
-- tracking entry in the same transaction after reversing the later validation
-- migration using its recorded reason rewrite receipts.
