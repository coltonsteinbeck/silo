/**
 * Models Silo can send, plus snapshot ids an API response may report.
 * Cost lookup matches provider and model exactly, so each entry needs its
 * own provider_pricing row. Video and realtime defaults are omitted: those
 * paths do not price through that table.
 */
const openaiText = 'gpt-6-luna' as const;
const openaiImage = 'gpt-image-2.5-flare' as const;
const openaiImageSnapshot = 'gpt-image-2.5-flare-2026-09-08' as const;
const xaiText = 'grok-4.20-non-reasoning' as const;
const xaiTextSnapshot = 'grok-4.20-0309-non-reasoning' as const;
const xaiImage = 'grok-imagine-image' as const;
const xaiImageSnapshot = 'grok-imagine-image-2026-03-02' as const;

export const billedModelIds = [
  { provider: 'openai', model: openaiText },
  { provider: 'openai', model: openaiImage },
  { provider: 'openai', model: openaiImageSnapshot },
  { provider: 'xai', model: xaiText },
  { provider: 'xai', model: xaiTextSnapshot },
  { provider: 'xai', model: xaiImage },
  { provider: 'xai', model: xaiImageSnapshot }
] as const;

export const defaultModels = {
  openai: {
    text: openaiText,
    image: openaiImage
  },
  xai: {
    text: xaiText,
    image: xaiImage,
    video: 'grok-imagine-video',
    baseURL: 'https://api.x.ai/v1'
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
