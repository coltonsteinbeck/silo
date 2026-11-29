-- The previous transaction installed the guard for new writes. Validate
-- existing rows now without holding the earlier exclusive DDL lock.
ALTER TABLE public.quota_usage_reservations
  VALIDATE CONSTRAINT quota_rejection_reason_requires_evidence;

-- Before removing the guard, delete this validation's tracking row as part
-- of the guard rollback. The installed constraint enforces the same writes.
