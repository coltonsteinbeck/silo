import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'bun:test';
import {
  billedModelIds,
  defaultModels,
  resolveActiveOpenAIImageModel
} from '../../config/active-models';
import { ProviderConfigSchema } from '../../config/schema';
import {
  findMissingProviderPrices,
  findPricedModels,
  missingProviderPriceMessage
} from '../../config/provider-pricing-coverage';

const migrationsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../supabase/migrations'
);

function readMigrations(): string {
  return readdirSync(migrationsDir)
    .filter(name => name.endsWith('.sql'))
    .sort()
    .map(name => readFileSync(path.join(migrationsDir, name), 'utf8'))
    .join('\n');
}

// Pricing SQL at 168bacf^ (parent of #83). Active xAI defaults were already
// grok-4.20-non-reasoning and grok-imagine-image; only grok-3-mini was priced.
const pricingBeforeXaiModelFix = `
INSERT INTO provider_pricing (provider, model, input_cost_per_1k, output_cost_per_1k, image_cost, voice_cost_per_minute)
VALUES
    ('openai', 'gpt-image-1', NULL, NULL, 0.0400, NULL),
    ('xai', 'grok-3-mini', 0.00030, 0.00050, NULL, NULL)
ON CONFLICT DO NOTHING;
INSERT INTO provider_pricing (
    provider, model, input_cost_per_1k, output_cost_per_1k, effective_from
)
VALUES ('openai', 'gpt-6-luna', 0.000100, 0.000500, DATE '2026-10-04')
ON CONFLICT (provider, model, effective_from) DO NOTHING;
`;

describe('provider pricing coverage', () => {
  test('flags the xAI defaults that shipped before pricing migration #83', () => {
    const required = [
      { provider: 'xai', model: 'grok-4.20-non-reasoning' },
      { provider: 'xai', model: 'grok-imagine-image' },
      { provider: 'openai', model: 'gpt-6-luna' },
      { provider: 'openai', model: 'gpt-image-1' }
    ];
    const missing = findMissingProviderPrices(pricingBeforeXaiModelFix, required);

    expect(missing).toEqual([
      { provider: 'xai', model: 'grok-4.20-non-reasoning' },
      { provider: 'xai', model: 'grok-imagine-image' }
    ]);
    expect(missingProviderPriceMessage(missing)).toContain('Add an insert migration');
  });

  test('flags the Flare alias and snapshot when only gpt-image-1 is priced', () => {
    const missing = findMissingProviderPrices(pricingBeforeXaiModelFix, [
      { provider: 'openai', model: 'gpt-image-2.5-flare' },
      { provider: 'openai', model: 'gpt-image-2.5-flare-2026-09-08' }
    ]);

    expect(missing.map(model => model.model)).toEqual([
      'gpt-image-2.5-flare',
      'gpt-image-2.5-flare-2026-09-08'
    ]);
  });

  test('reads provider and model by column name', () => {
    const priced = findPricedModels(`
      INSERT INTO public.provider_pricing (effective_from, model, provider)
      VALUES (DATE '2026-10-12', 'grok-imagine-image-2026-03-02', 'xai')
      ON CONFLICT (provider, model, effective_from) DO NOTHING;
    `);

    expect(priced).toEqual([{ provider: 'xai', model: 'grok-imagine-image-2026-03-02' }]);
  });

  test('fails again when a priced snapshot is removed', () => {
    const sql = readMigrations().replaceAll("'grok-4.20-0309-non-reasoning'", "'grok-retired'");
    const missing = findMissingProviderPrices(sql, billedModelIds);

    expect(missing).toEqual([{ provider: 'xai', model: 'grok-4.20-0309-non-reasoning' }]);
    expect(missingProviderPriceMessage(missing)).toContain('xai/grok-4.20-0309-non-reasoning');
  });

  test('current migrations price every active model id', () => {
    const missing = findMissingProviderPrices(readMigrations(), billedModelIds);
    if (missing.length > 0) {
      throw new Error(missingProviderPriceMessage(missing));
    }
    expect(missing).toEqual([]);
  });

  test('config defaults stay on the billed aliases', () => {
    const parsed = ProviderConfigSchema.parse({
      openai: { apiKey: 'key' },
      xai: { apiKey: 'key' }
    });

    expect(parsed.openai?.model).toBe(defaultModels.openai.text);
    expect(parsed.openai?.imageModel).toBe(defaultModels.openai.image);
    expect(parsed.xai?.model).toBe(defaultModels.xai.text);
    expect(parsed.xai?.imageModel).toBe(defaultModels.xai.image);
    expect(parsed.xai?.videoModel).toBe(defaultModels.xai.video);
    expect(parsed.xai?.baseURL).toBe(defaultModels.xai.baseURL);
  });

  test('retired OpenAI image names resolve to the active image model', () => {
    expect(resolveActiveOpenAIImageModel('gpt-image-1')).toBe(defaultModels.openai.image);
    expect(resolveActiveOpenAIImageModel('gpt-image-1.5')).toBe(defaultModels.openai.image);
    expect(resolveActiveOpenAIImageModel(defaultModels.openai.image)).toBe(
      defaultModels.openai.image
    );
    expect(resolveActiveOpenAIImageModel('gpt-image-1-mini')).toBe('gpt-image-1-mini');
  });
});
