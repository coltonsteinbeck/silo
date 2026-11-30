-- Permanently retire the legacy fallback policies on upgraded databases.
-- Identity and reconciler rollbacks keep this repair and its ledger entry.
DROP POLICY IF EXISTS quota_backend_read ON public.quota_usage_reservations;
DROP POLICY IF EXISTS quota_backend_update ON public.quota_usage_reservations;
