import { defaultImageModels, ProviderConfigSchema } from './schema';

/**
 * Models Silo can send, plus snapshot ids an API response may report.
 * Cost lookup matches provider and model exactly, so each entry needs its
 * own provider_pricing row. This catalog covers the active text and image
 * lanes. Realtime pricing and video accounting have separate contracts.
 */
const openai = ProviderConfigSchema.shape.openai.unwrap().parse({});
const xai = ProviderConfigSchema.shape.xai.unwrap().parse({});
const openaiImageSnapshot = 'gpt-image-2.5-flare-2026-09-08' as const;
const xaiTextSnapshot = 'grok-4.20-0309-non-reasoning' as const;
const xaiImageSnapshot = 'grok-imagine-image-2026-03-02' as const;

export const billedModelIds = [
  { provider: 'openai', model: openai.model, pricing: 'text' },
  { provider: 'openai', model: openai.imageModel, pricing: 'image_tokens' },
  { provider: 'openai', model: openaiImageSnapshot, pricing: 'image_tokens' },
  { provider: 'xai', model: xai.model, pricing: 'text' },
  { provider: 'xai', model: xaiTextSnapshot, pricing: 'text' },
  { provider: 'xai', model: xai.imageModel, pricing: 'image' },
  { provider: 'xai', model: xaiImageSnapshot, pricing: 'image' }
] as const;

export const defaultModels = {
  openai: {
    text: openai.model,
    image: defaultImageModels.openai
  },
  xai: {
    text: xai.model,
    image: defaultImageModels.xai,
    video: xai.videoModel,
    baseURL: xai.baseURL
  }
} as const;

/** Snapshot identifiers the provider may return instead of the alias Silo sends. */
export const reportedModelIds = {
  openaiImage: openaiImageSnapshot,
  xaiText: xaiTextSnapshot,
  xaiImage: xaiImageSnapshot
} as const;

export const legacyOpenAIImageModels = ['gpt-image-1', 'gpt-image-1.5'] as const;

/** Older command payloads still name retired OpenAI image models. Send the active image model instead. */
export function resolveActiveOpenAIImageModel(model: string): string {
  return (legacyOpenAIImageModels as readonly string[]).includes(model)
    ? defaultModels.openai.image
    : model;
}
