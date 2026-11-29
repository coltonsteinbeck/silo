-- A NULL on an older summary means completeness has not been measured yet.
ALTER TABLE public.guild_cost_summary
  ADD COLUMN IF NOT EXISTS unknown_cost_events BIGINT;

-- Rollback after reverting the writer: drop unknown_cost_events and remove
-- this migration's ledger entry in the same transaction.
