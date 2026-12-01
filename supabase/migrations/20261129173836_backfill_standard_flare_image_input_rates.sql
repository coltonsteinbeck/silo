-- Backfill only the published standard schedule with a missing modality rate.
-- https://developers.openai.com/api/docs/models/gpt-image-2.5-flare
WITH updated_rates AS (
  UPDATE public.provider_pricing
  SET image_input_cost_per_1k = 0.008
  WHERE provider = 'openai'
    AND model IN ('gpt-image-2.5-flare', 'gpt-image-2.5-flare-2026-09-08')
    AND effective_from = DATE '2026-10-20'
    AND input_cost_per_1k = 0.005
    AND output_cost_per_1k = 0.030
    AND image_input_cost_per_1k IS NULL
    AND image_cost IS NULL
    AND voice_cost_per_minute IS NULL
  RETURNING *
)
INSERT INTO app_private.pricing_migration_receipts (migration_name, rate_id, applied_rate)
SELECT '20261129173836_backfill_standard_flare_image_input_rates.sql', id, to_jsonb(updated_rates)
FROM updated_rates
ON CONFLICT (migration_name, rate_id) DO NOTHING;

-- To roll back, set image_input_cost_per_1k to NULL only on rates whose IDs
-- and typed rows match this migration's receipts. Compare each rate with
-- IS NOT DISTINCT FROM against
-- jsonb_populate_record(NULL::public.provider_pricing, applied_rate).
-- Delete those receipts and the ledger entry in the same transaction.
-- Preserve rates without a matching receipt, including later end-date edits.
