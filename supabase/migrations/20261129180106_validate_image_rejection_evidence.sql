-- The previous transaction installed the guard for new writes. Validate
-- existing rows now without holding the earlier exclusive DDL lock.
CREATE TABLE IF NOT EXISTS app_private.image_rejection_reason_rewrite_receipts (
  idempotency_key TEXT NOT NULL,
  reservation_created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (idempotency_key, reservation_created_at)
);
ALTER TABLE app_private.image_rejection_reason_rewrite_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app_private.image_rejection_reason_rewrite_receipts FROM PUBLIC;

WITH rewritten AS (
  UPDATE public.quota_usage_reservations
  SET reason = 'legacy_provider_model_not_found'
  WHERE reason = 'provider_model_not_found' AND rejection_request_id IS NULL
  RETURNING idempotency_key, created_at
)
INSERT INTO app_private.image_rejection_reason_rewrite_receipts
SELECT idempotency_key, created_at FROM rewritten
ON CONFLICT (idempotency_key, reservation_created_at) DO NOTHING;

ALTER TABLE public.quota_usage_reservations
  VALIDATE CONSTRAINT quota_usage_reservations_settlement_version,
  VALIDATE CONSTRAINT quota_usage_reservations_attempt_shape,
  VALIDATE CONSTRAINT quota_usage_reservations_rejection_evidence,
  VALIDATE CONSTRAINT quota_rejection_reason_requires_evidence;

-- To roll back the rewrite, pause admission and reverse dependent migrations,\n-- including 20261129235900_confirm_quota_recovery.sql.
-- In a transaction, remove quota_rejection_reason_requires_evidence before
-- restoring the exact rows recorded here:
-- UPDATE public.quota_usage_reservations AS r
-- SET reason = 'provider_model_not_found'
-- FROM app_private.image_rejection_reason_rewrite_receipts AS receipt
-- WHERE r.idempotency_key = receipt.idempotency_key
--   AND r.created_at = receipt.reservation_created_at
--   AND r.rejection_request_id IS NULL
--   AND r.reason = 'legacy_provider_model_not_found';
-- To roll back only this migration, recreate the preceding guard with
-- CHECK (reason IS DISTINCT FROM 'provider_model_not_found' OR
-- rejection_request_id IS NOT NULL) NOT VALID before committing. Drop the
-- receipt table and remove this migration's tracking entry. If also reversing
-- the guard migration, leave the guard absent and remove both tracking entries.
-- Use the schema ledger procedure in docs/QUOTA_RECOVERY.md.
