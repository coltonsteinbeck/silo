-- The previous transaction installed the guard for new writes. Validate
-- existing rows now without holding the earlier exclusive DDL lock.
UPDATE public.quota_usage_reservations
SET reason = 'legacy_provider_model_not_found'
WHERE reason = 'provider_model_not_found' AND rejection_request_id IS NULL;

ALTER TABLE public.quota_usage_reservations
  VALIDATE CONSTRAINT quota_usage_reservations_settlement_version,
  VALIDATE CONSTRAINT quota_usage_reservations_attempt_shape,
  VALIDATE CONSTRAINT quota_usage_reservations_rejection_evidence,
  VALIDATE CONSTRAINT quota_rejection_reason_requires_evidence;

-- Before removing these guards, delete this validation's tracking row as part
-- of the guard rollback. Validation does not change enforcement for new writes.
