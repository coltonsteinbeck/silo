-- Direct Images API rates in USD per thousand tokens.
-- https://developers.openai.com/api/docs/models/gpt-image-2.5-flare
ALTER TABLE public.provider_pricing
  ADD COLUMN IF NOT EXISTS image_input_cost_per_1k DECIMAL(10,6);

INSERT INTO public.provider_pricing
  (provider, model, effective_from, input_cost_per_1k, image_input_cost_per_1k, output_cost_per_1k)
VALUES
  ('openai', 'gpt-image-2.5-flare', DATE '2026-10-20', 0.005, 0.008, 0.030),
  ('openai', 'gpt-image-2.5-flare-2026-09-08', DATE '2026-10-20', 0.005, 0.008, 0.030)
ON CONFLICT (provider, model, effective_from) DO NOTHING;

-- To roll back the seed after reverting the client, delete the two rates
-- for the release date and this migration's tracking row in one transaction.
-- Retain the nullable column so later pricing rows and analytics stay intact.
