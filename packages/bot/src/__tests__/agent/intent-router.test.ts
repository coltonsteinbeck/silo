import { describe, expect, mock, test } from 'bun:test';
import type { TextProvider } from '@silo/core';
import { routeAgentIntent } from '../../agent/intent-router';

describe('agent intent router', () => {
  test('only resolves a short follow-up to an explicit prior image request', async () => {
    const text = 'Generate me another one';
    const previousUserText = 'Draw an image of a fox';
    const route = await routeAgentIntent({ text, previousUserText });
    expect(route.intent).toBe('image_generate');
    expect(route.requestedTools[0]?.input?.prompt).toContain(previousUserText);
    const watercolor = 'Generate me a watercolor of a lighthouse';
    const repeat = await routeAgentIntent({ text, previousUserText: watercolor });
    expect(repeat.intent).toBe('image_generate');
    expect(repeat.requestedTools[0]?.input?.prompt).toBe(watercolor);
    for (const prior of [
      'Generate me a critique of this painting',
      'Create a review of this image',
      'Describe an image',
      'Generate me an image prompt',
      'Do not draw an image',
      'Write a story'
    ]) {
      expect((await routeAgentIntent({ text, previousUserText: prior })).intent).toBe('clarify');
    }
    expect((await routeAgentIntent({ text: 'Generate me a story', previousUserText })).intent).toBe(
      'answer'
    );
  });

  test.each([
    ['Can you generate me a portrait of a fox?', 'image_generate'],
    ['Generate me a watercolor of a lighthouse', 'image_generate'],
    ['Generate me an image with text', 'image_generate'],
    ['Generate me an image for my story', 'image_generate'],
    ['Generate me a logo in black and white', 'image_generate'],
    ['Generate me an in-game image', 'image_generate'],
    ['Generate me an image of:a cat', 'image_generate'],
    ['Generate me a logo with: blue letters', 'image_generate'],
    ['Generate me an image of(foxes)', 'image_generate'],
    ['Generate me a description of:a cat image', 'answer'],
    ['Generate me a black-on-white logo', 'image_generate'],
    ['Generate me an on-brand logo', 'image_generate'],
    ['Generate me an image in watercolor', 'image_generate'],
    ['Generate me a description of an in-game image', 'answer'],
    ['Generate me a story illustration of a fox', 'image_generate'],
    ['Generate me a script to draw an image', 'answer'],
    ['Generate me a prompt describing a picture', 'answer'],
    ['Generate me an image with the words "generate me"', 'image_generate'],
    ['Generate me a description of a logo', 'answer'],
    ['Generate me a story', 'answer'],
    ['Generate me an image prompt', 'answer'],
    ['Generate me a poster for my song', 'image_generate'],
    ['Generate me a story about a portrait', 'answer'],
    ['Generate me a caption for my image', 'answer'],
    ['Generate me a critique of this painting', 'answer'],
    ['Generate me a comparison of watercolor and oil', 'answer'],
    ['Generate me a critique of this image', 'answer'],
    ['Generate me a dragon', 'clarify'],
    ['Generate me one', 'clarify'],
    ['Generate me a poem about a portrait', 'answer'],
    ['Generate me a list of image models', 'answer'],
    ['Generate me a password', 'answer'],
    ['Do not generate me an image', 'answer'],
    ['Explain "generate me an image"', 'answer'],
    ['What does "generate me a portrait" mean?', 'answer'],
    ['Generate me a video of a portrait', 'video_generate']
  ] as const)('routes conversational request %s', async (text, intent) => {
    const route = await routeAgentIntent({ text });
    expect(route.intent).toBe(intent);
    expect(route.requestedTools.some(t => t.name === 'image_generation')).toBe(
      intent === 'image_generate'
    );
  });

  test.each([
    'What are the newest Street Fighter patch notes?',
    'latest SF6 balance patch',
    'current mortgage rates',
    "today's NBA scores",
    'who is winning the NBA finals rn?',
    'How are you? Who is winning the NBA finals rn?',
    'Who is winning? When is the next game? What is the current score?',
    'Search the web for recent news',
    'find a video about the latest release',
    'write fictional patch notes for my game',
    'what is Street Fighter?',
    'summarize this URL https://example.com/patch'
  ])('never infers web search from an ordinary prompt: %s', async text => {
    const result = await routeAgentIntent({ text });
    expect(result.intent).toBe('answer');
    expect(result.requestedTools).toEqual([]);
    expect(result).not.toHaveProperty('searchableQuestionCount');
  });

  test.each(['draw a cyberpunk Ryu poster', 'generate an image of a Discord banner'])(
    'routes explicit image creation: %s',
    async prompt => {
      const result = await routeAgentIntent({ text: prompt });

      expect(result.intent).toBe('image_generate');
      expect(result.requestedTools[0]?.name).toBe('image_generation');
    }
  );

  test('routes image-only attachment turns to vision analysis instead of empty prompt clarify', async () => {
    const result = await routeAgentIntent({ text: '', hasImageAttachments: true });

    expect(result.intent).toBe('vision_analyze');
    expect(result.reason).toBe('image_only_vision_context');
    expect(result.clarificationReason).toBeUndefined();
    expect(result.requestedTools).toEqual([]);
  });

  test.each([
    'Keep this image but make its background blue.',
    'Please keep the photo and change the background to white.',
    'Use this picture but make the background green.'
  ])('routes an explicit background edit with a reference: %s', async text => {
    const result = await routeAgentIntent({ text, hasImageAttachments: true });
    expect(result.intent).toBe('image_edit');
    expect(result.requestedTools).toEqual([
      { name: 'image_generation', input: { prompt: text, action: 'edit' } }
    ]);
  });

  test.each([
    'Explain how to keep this image but make its background blue.',
    'Describe this image but make the explanation short.',
    'Keep this image but make a poem about its background.',
    'Quoted text: "Keep this image but make its background blue." Summarize it.'
  ])(
    'does not turn informational or quoted background wording into a paid edit: %s',
    async text => {
      const result = await routeAgentIntent({ text, hasImageAttachments: true });
      expect(result.requestedTools.some(tool => tool.name === 'image_generation')).toBe(false);
    }
  );

  test('requires an actual reference for background editing', async () => {
    const result = await routeAgentIntent({
      text: 'Keep this image but make its background blue.'
    });
    expect(result.requestedTools).toEqual([]);
  });

  test.each(['describe this image', 'find an image URL for Ryu', 'what image model do you use?'])(
    'does not generate images for informational image prompt: %s',
    async prompt => {
      const result = await routeAgentIntent({ text: prompt, hasImageAttachments: true });

      expect(result.requestedTools.some(tool => tool.name === 'image_generation')).toBe(false);
    }
  );

  test.each(['make a 5 second video of this scene', 'animate this attached image'])(
    'routes explicit video creation: %s',
    async prompt => {
      const result = await routeAgentIntent({ text: prompt });

      expect(result.intent).toBe('video_generate');
      expect(result.requestedTools[0]?.name).toBe('video_generation');
    }
  );

  test.each(['find a video about SF6', 'summarize this video transcript'])(
    'does not generate videos for informational video prompt: %s',
    async prompt => {
      const result = await routeAgentIntent({ text: prompt });

      expect(result.requestedTools.some(tool => tool.name === 'video_generation')).toBe(false);
    }
  );

  test('clarifies ambiguous paid actions without spending on a classifier', async () => {
    const textProvider: TextProvider = {
      name: 'openai',
      capabilities: { vision: true },
      isConfigured: () => true,
      generateText: mock(async () => ({
        content:
          '{"intent":"clarify","confidence":0.9,"reason":"ambiguous_media","clarificationReason":"Please clarify the target action."}',
        model: 'classifier'
      }))
    };

    const result = await routeAgentIntent({
      text: 'Can you make this better?',
      hasImageAttachments: true,
      textProvider,
      inputSafetyDecision: { action: 'allow', contextEligible: true, failed: false }
    });

    expect(result.intent).toBe('clarify');
    expect(result.requestedTools).toEqual([]);
    expect(textProvider.generateText).not.toHaveBeenCalled();
  });

  test.each([
    ['blocked', { action: 'block', contextEligible: false, failed: false }],
    ['failed', { action: 'allow', contextEligible: true, failed: true }],
    ['missing', undefined]
  ] as const)(
    'does not classify ambiguous %s input with a model',
    async (_label, inputSafetyDecision) => {
      const textProvider: TextProvider = {
        name: 'openai',
        capabilities: { vision: true },
        isConfigured: () => true,
        generateText: mock(async () => ({
          content: '{"intent":"image_edit"}',
          model: 'classifier'
        }))
      };

      const result = await routeAgentIntent({
        text: 'Can you make this better?',
        hasImageAttachments: true,
        textProvider,
        inputSafetyDecision
      });

      expect(result.intent).toBe('clarify');
      expect(textProvider.generateText).not.toHaveBeenCalled();
    }
  );

  test.each(['search', 'unsupported_intent'])(
    'does not accept model-selected %s as an ambiguous intent',
    async intent => {
      const textProvider: TextProvider = {
        name: 'openai',
        capabilities: { vision: true },
        isConfigured: () => true,
        generateText: mock(async () => ({
          content: JSON.stringify({ intent, confidence: 0.99 }),
          model: 'classifier'
        }))
      };

      const result = await routeAgentIntent({
        text: 'Can you make this better?',
        hasImageAttachments: true,
        textProvider,
        inputSafetyDecision: { action: 'allow', contextEligible: true, failed: false }
      });

      expect(result.intent).toBe('clarify');
      expect(result.requestedTools).toEqual([]);
    }
  );
});
