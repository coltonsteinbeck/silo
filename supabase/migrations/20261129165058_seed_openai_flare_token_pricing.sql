-- Direct Images API rates in USD per thousand tokens.
-- https://developers.openai.com/api/docs/models/gpt-image-2.5-flare
ALTER TABLE public.provider_pricing
  ADD COLUMN IF NOT EXISTS image_input_cost_per_1k DECIMAL(10,6);

INSERT INTO public.provider_pricing
  (provider, model, effective_from, input_cost_per_1k, image_input_cost_per_1k, output_cost_per_1k)
VALUES
  ('openai', 'gpt-image-2.5-flare', DATE '2026-10-20', 0.005, 0.008, 0.030),
  ('openai', 'gpt-image-2.5-flare-2026-09-08', DATE '2026-10-20', 0.005, 0.008, 0.030)
ON CONFLICT (provider, model, effective_from) DO NOTHING
RETURNING id, provider, model, effective_from, input_cost_per_1k,
  image_input_cost_per_1k, output_cost_per_1k, image_cost, voice_cost_per_minute,
  effective_to;

-- Save the RETURNING output as the receipt for rows inserted by this migration.
-- To roll back the seed after reverting the client, delete only the recorded
-- IDs whose full returned values still match using IS NOT DISTINCT FROM
-- for nullable fields, and delete this migration's
-- tracking row in the same transaction. Preserve rates when the receipt is
-- unavailable and preserve any existing or subsequently edited rates.
-- Retain the nullable column so later pricing rows and analytics stay intact.
