-- Backfill only the published standard schedule with a missing modality rate.
-- https://developers.openai.com/api/docs/models/gpt-image-2.5-flare
UPDATE public.provider_pricing
SET image_input_cost_per_1k = 0.008
WHERE provider = 'openai'
  AND model IN ('gpt-image-2.5-flare', 'gpt-image-2.5-flare-2026-09-08')
  AND effective_from = DATE '2026-10-20'
  AND effective_to IS NULL
  AND input_cost_per_1k = 0.005
  AND output_cost_per_1k = 0.030
  AND image_input_cost_per_1k IS NULL
  AND image_cost IS NULL
  AND voice_cost_per_minute IS NULL
RETURNING id, provider, model, effective_from, input_cost_per_1k,
  image_input_cost_per_1k, output_cost_per_1k;

-- Save the returned rows as the rollback receipt. In a transaction, restore
-- image_input_cost_per_1k to NULL only for those IDs while all returned
-- values and the qualifying NULL fields still match. Delete this migration's
-- ledger entry in the same transaction. Without a receipt, retain the rates.
