import { expect, test } from 'bun:test';
import { defaultModels, resolveActiveOpenAIImageModel } from '../../config/active-models';
import { ConfigLoader } from '../../config/loader';
import { ProviderConfigSchema } from '../../config/schema';
import { withEnv } from '../../test-setup';

test('provider defaults select the catalog aliases', () => {
  const parsed = ProviderConfigSchema.parse({ openai: {}, xai: {} });
  expect(parsed.openai).toMatchObject({
    model: defaultModels.openai.text,
    imageModel: defaultModels.openai.image
  });
  expect(parsed.xai).toMatchObject({
    model: defaultModels.xai.text,
    imageModel: defaultModels.xai.image,
    videoModel: defaultModels.xai.video,
    baseURL: defaultModels.xai.baseURL
  });
});

test('legacy OpenAI image requests select Flare and leave explicit snapshots intact', () => {
  expect(resolveActiveOpenAIImageModel('gpt-image-1')).toBe(defaultModels.openai.image);
  expect(resolveActiveOpenAIImageModel('gpt-image-1.5')).toBe(defaultModels.openai.image);
  expect(resolveActiveOpenAIImageModel('gpt-image-1-mini')).toBe('gpt-image-1-mini');
});

test('environment model and workload overrides survive config loading', () => {
  const routine = { provider: 'openai', model: 'routine-model' };
  const fallback = { provider: 'xai', model: 'fallback-model' };
  const roles = {
    routine,
    analysis: routine,
    complex: routine,
    summary: routine,
    extraction: routine,
    fallback
  };
  const restore = withEnv({
    DISCORD_TOKEN: 'a'.repeat(60),
    DISCORD_CLIENT_ID: 'fixture-client',
    DATABASE_URL: 'postgresql://example.invalid/db',
    OPENAI_API_KEY: 'fixture-key',
    XAI_API_KEY: 'fixture-key',
    OPENAI_MODEL: 'openai-text-override',
    OPENAI_IMAGE_MODEL: 'openai-image-override',
    XAI_MODEL: 'xai-text-override',
    XAI_IMAGE_MODEL: 'xai-image-override',
    XAI_VIDEO_MODEL: 'xai-video-override',
    TEXT_MODEL_ROLES: JSON.stringify(roles)
  });
  try {
    const loaded = ConfigLoader.load();
    expect(loaded.providers.openai).toMatchObject({
      model: 'openai-text-override',
      imageModel: 'openai-image-override'
    });
    expect(loaded.providers.xai).toMatchObject({
      model: 'xai-text-override',
      imageModel: 'xai-image-override',
      videoModel: 'xai-video-override'
    });
    expect(loaded.textRouting).toMatchObject(roles);
  } finally {
    restore();
  }
});
