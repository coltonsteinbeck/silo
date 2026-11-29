-- Distinguish historical releases that predate structured rejection evidence.
UPDATE public.quota_usage_reservations
SET reason = 'legacy_provider_model_not_found'
WHERE reason = 'provider_model_not_found' AND rejection_request_id IS NULL;

ALTER TABLE public.quota_usage_reservations
  DROP CONSTRAINT IF EXISTS quota_rejection_reason_requires_evidence,
  ADD CONSTRAINT quota_rejection_reason_requires_evidence CHECK (
    reason IS DISTINCT FROM 'provider_model_not_found' OR rejection_request_id IS NOT NULL
  ) NOT VALID;
ALTER TABLE public.quota_usage_reservations
  VALIDATE CONSTRAINT quota_rejection_reason_requires_evidence;

-- To revert the guard, drop this constraint and delete this migration's
-- tracking row in the same transaction. Keep the truthful legacy reason.
