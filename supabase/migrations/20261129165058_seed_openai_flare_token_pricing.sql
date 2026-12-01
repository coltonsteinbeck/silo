-- Direct Images API rates in USD per thousand tokens.
-- https://developers.openai.com/api/docs/models/gpt-image-2.5-flare
ALTER TABLE public.provider_pricing
  ADD COLUMN IF NOT EXISTS image_input_cost_per_1k DECIMAL(10,6);

CREATE TABLE IF NOT EXISTS app_private.pricing_migration_receipts (
  migration_name TEXT NOT NULL,
  rate_id BIGINT NOT NULL,
  applied_rate JSONB NOT NULL,
  PRIMARY KEY (migration_name, rate_id)
);
ALTER TABLE app_private.pricing_migration_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app_private.pricing_migration_receipts FROM PUBLIC;

WITH inserted_rates AS (
  INSERT INTO public.provider_pricing
    (provider, model, effective_from, input_cost_per_1k, image_input_cost_per_1k, output_cost_per_1k)
  VALUES
    ('openai', 'gpt-image-2.5-flare', DATE '2026-10-20', 0.005, 0.008, 0.030),
    ('openai', 'gpt-image-2.5-flare-2026-09-08', DATE '2026-10-20', 0.005, 0.008, 0.030)
  ON CONFLICT (provider, model, effective_from) DO NOTHING
  RETURNING *
)
INSERT INTO app_private.pricing_migration_receipts (migration_name, rate_id, applied_rate)
SELECT '20261129165058_seed_openai_flare_token_pricing.sql', id, to_jsonb(inserted_rates)
FROM inserted_rates
ON CONFLICT (migration_name, rate_id) DO NOTHING;

-- To roll back the seed after reverting the client and dependent backfills,
-- delete only rates whose IDs and typed rows match this migration's receipts.
-- Compare each rate with IS NOT DISTINCT FROM against
-- jsonb_populate_record(NULL::public.provider_pricing, applied_rate).
-- Delete those receipts and the ledger entry in the same transaction.
-- Preserve rates without a matching receipt, including later operator edits.
-- Retain the nullable column so later pricing rows and analytics stay intact.
