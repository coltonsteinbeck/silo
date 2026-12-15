import { fixtureMediaSafety } from '../fixtures/local-media-safety';
import { describe, test, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { OpenAIProvider, toOpenAIImageSize } from '../../providers/openai';
import { APIError } from 'openai';
import * as mediaDownload from '../../services/media-download';
import {
  classifyOpenAIImageModelRejection,
  ImageModelRejectedBeforeGenerationError
} from '../../providers/image-rejection';

function imageApiError(
  status: number,
  code: string | null,
  param: string | null = 'model',
  requestId: string | null = 'req_synthetic_1'
) {
  return APIError.generate(
    status,
    { error: { code, param, message: 'synthetic rejection' } },
    undefined,
    new globalThis.Headers(requestId === null ? undefined : { 'x-request-id': requestId })
  );
}

fixtureMediaSafety();

describe('structured image rejection classification', () => {
  test.each([400, 404])('accepts a correlated model-not-found response with status %d', status => {
    const rejected = classifyOpenAIImageModelRejection(imageApiError(status, 'model_not_found'));
    expect(rejected).toBeInstanceOf(ImageModelRejectedBeforeGenerationError);
    expect(rejected?.evidence).toEqual({
      provider: 'openai',
      status,
      code: 'model_not_found',
      requestId: 'req_synthetic_1'
    });
  });

  test('accepts model-not-found responses whose parameter is null or omitted', () => {
    const noParam = APIError.generate(
      404,
      { error: { code: 'model_not_found' } },
      undefined,
      new globalThis.Headers({ 'x-request-id': 'req_synthetic_1' })
    );
    for (const error of [imageApiError(404, 'model_not_found', null), noParam]) {
      expect(classifyOpenAIImageModelRejection(error)?.evidence).toEqual({
        provider: 'openai',
        status: 404,
        code: 'model_not_found',
        requestId: 'req_synthetic_1'
      });
    }
  });

  test.each([
    imageApiError(400, null),
    imageApiError(400, 'content_policy_violation'),
    imageApiError(400, 'model_not_found', 'prompt'),
    imageApiError(404, 'model_not_found', 'model', null),
    imageApiError(404, 'model_not_found', 'model', 'invalid/request'),
    imageApiError(404, 'model_not_found', 'model', 'x'.repeat(129)),
    imageApiError(429, 'model_not_found'),
    imageApiError(500, 'model_not_found'),
    new Error('400 The model does not exist')
  ])('does not infer non-generation from prose or other errors', error => {
    expect(classifyOpenAIImageModelRejection(error)).toBeNull();
  });
});

describe('toOpenAIImageSize', () => {
  test('returns each valid size unchanged', () => {
    const validSizes = [
      '256x256',
      '512x512',
      '1024x1024',
      '1024x1536',
      '1536x1024',
      'auto'
    ] as const;

    for (const size of validSizes) {
      expect(toOpenAIImageSize(size)).toBe(size);
    }
  });

  test('returns default size for invalid/undefined inputs', () => {
    expect(toOpenAIImageSize(undefined)).toBe('1024x1024');
    expect(toOpenAIImageSize('bad-size')).toBe('1024x1024');
  });
});

describe('OpenAIProvider capabilities', () => {
  test('exposes expected vision capabilities', () => {
    const provider = new OpenAIProvider();

    expect(provider.capabilities).toBeDefined();
    expect(provider.capabilities).toStrictEqual({
      vision: true,
      maxImagesPerRequest: 1,
      maxImageReferences: 5
    });
  });
});

describe('OpenAIProvider.generateImage error handling', () => {
  let provider: OpenAIProvider;
  let consoleErrorSpy: ReturnType<typeof mock>;
  let originalConsoleError: typeof console.error;

  beforeEach(() => {
    provider = new OpenAIProvider('sk-test');
    consoleErrorSpy = mock(() => {});
    originalConsoleError = console.error;
    console.error = consoleErrorSpy as any;
  });

  afterEach(() => {
    console.error = originalConsoleError;
  });

  test('redacts secrets in thrown error messages and logs', async () => {
    const fakeSecret = 'sk-super-secret-123';
    const fakeBearer = 'Bearer token-value-123';
    const fakeXai = 'xai-sensitive-token';

    (provider as any).client = {
      images: {
        generate: mock(async () => {
          throw new Error(`boom ${fakeSecret} ${fakeBearer} ${fakeXai}`);
        })
      }
    };

    let thrownMessage = '';
    try {
      await provider.generateImage('draw cat');
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : String(error);
    }

    const loggedOutput = consoleErrorSpy.mock.calls
      .flatMap(call => call.map(part => String(part)))
      .join(' ');

    expect(thrownMessage).toContain('OpenAI image generation failed:');
    expect(thrownMessage).toContain('provider request failed');
    expect(thrownMessage).not.toContain(fakeSecret);
    expect(thrownMessage).not.toContain(fakeBearer);
    expect(thrownMessage).not.toContain(fakeXai);

    expect(loggedOutput).not.toContain('boom');
    expect(loggedOutput).not.toContain(fakeSecret);
    expect(loggedOutput).not.toContain(fakeBearer);
    expect(loggedOutput).not.toContain(fakeXai);
  });

  test('throws on malformed image response payload', async () => {
    (provider as any).client = {
      images: {
        generate: mock(async () => ({ data: [] }))
      }
    };

    await expect(provider.generateImage('draw cat')).rejects.toThrow(
      'OpenAI image generation failed: No image data from OpenAI'
    );
  });

  test('throws when response has no url and no base64 data', async () => {
    (provider as any).client = {
      images: {
        generate: mock(async () => ({ data: [{}] }))
      }
    };

    await expect(provider.generateImage('draw cat')).rejects.toThrow(
      'OpenAI image generation failed: No image URL from OpenAI'
    );
  });

  test('preserves a structured model rejection for quota settlement', async () => {
    (provider as any).client = {
      images: {
        generate: mock(async () => {
          throw imageApiError(404, 'model_not_found', null);
        })
      }
    };
    await expect(provider.generateImage('synthetic prompt')).rejects.toBeInstanceOf(
      ImageModelRejectedBeforeGenerationError
    );
  });
});

describe('OpenAIProvider image editing', () => {
  test.each([false, true, undefined])(
    'requires an affirmative moderation result for the generated bytes (flagged=%p)',
    async flagged => {
      const provider = new OpenAIProvider('sk-test');
      const generate = mock(async () => ({
        data: [{ b64_json: 'AQID' }],
        usage: { input_tokens: 4, input_tokens_details: { image_tokens: 2 }, output_tokens: 3 }
      }));
      const create = mock(async () => ({ results: flagged === undefined ? [] : [{ flagged }] }));
      (provider as any).client = { images: { generate }, moderations: { create } };
      const result = await provider.generateImage('scene');
      expect(create).toHaveBeenCalledWith(
        {
          model: 'omni-moderation-latest',
          input: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }]
        },
        expect.objectContaining({ maxRetries: 0 })
      );
      expect(result.moderationFailure).toBe(
        flagged === false ? undefined : flagged === true ? 'denied' : 'unavailable'
      );
      expect(result.moderationPassed).toBe(flagged === false);
      expect(result.url).toBe(flagged === false ? 'data:image/png;base64,AQID' : '');
      expect(result.imageUsage).toEqual({ inputTokens: 4, imageInputTokens: 2, outputTokens: 3 });
    }
  );

  test('moderates legacy URL results once and delivers the checked bytes only', async () => {
    const provider = new OpenAIProvider('sk-test');
    const generate = mock(async () => ({ data: [{ url: 'https://example.org/signed-fixture' }] }));
    const download = spyOn(mediaDownload, 'downloadMedia').mockResolvedValue({
      contentType: 'image/png',
      bytes: Buffer.from([1, 2, 3])
    });
    const create = mock(async () => ({ results: [{ flagged: false }] }));
    (provider as any).client = { images: { generate }, moderations: { create } };
    try {
      const result = await provider.generateImage('scene');
      expect(download).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith(
        {
          model: 'omni-moderation-latest',
          input: [{ type: 'image_url', image_url: { url: result.url } }]
        },
        expect.anything()
      );
      expect(result).toMatchObject({ url: 'data:image/png;base64,AQID', moderationPassed: true });
    } finally {
      download.mockRestore();
    }
  });

  test('withholds generated media on moderation outage and preserves model usage', async () => {
    const provider = new OpenAIProvider('sk-test');
    const generate = mock(async () => ({
      data: [{ b64_json: 'AQID' }],
      model: 'reported-model',
      usage: { input_tokens: 7, input_tokens_details: { image_tokens: 2 }, output_tokens: 5 }
    }));
    (provider as any).client = {
      images: { generate },
      moderations: {
        create: async () => {
          throw new Error('moderation unavailable');
        }
      }
    };
    expect(await provider.generateImage('scene')).toMatchObject({
      model: 'reported-model',
      moderationFailure: 'unavailable',
      url: '',
      moderationPassed: false,
      imageUsage: { inputTokens: 7, imageInputTokens: 2, outputTokens: 5 }
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  test('keeps the reported image model even when the request used a priced alias', async () => {
    const provider = new OpenAIProvider('sk-test');
    const generate = mock(async (_body: Record<string, unknown>) => ({
      model: 'reported-image-fixture',
      data: [{ b64_json: 'AQID' }]
    }));
    (provider as any).client = { images: { generate } };
    const result = await provider.generateImage('draw cat');
    expect(generate.mock.calls[0]?.[0].model).toBe('gpt-image-2.5-flare');
    expect(result.model).toBe('reported-image-fixture');
  });

  test('uses Flare for default generation with supported options', async () => {
    const provider = new OpenAIProvider('sk-test');
    const generate = mock(
      async (_body: Record<string, unknown>, _options: Record<string, unknown>) => ({
        data: [{ b64_json: 'AQID' }]
      })
    );
    (provider as any).client = { images: { generate } };
    await provider.generateImage('draw cat', { size: '1536x1024', quality: 'high' });
    expect(generate.mock.calls[0]?.[0]).toMatchObject({
      model: 'gpt-image-2.5-flare',
      size: '1536x1024',
      quality: 'high',
      n: 1
    });
    expect(generate.mock.calls[0]?.[1]).toMatchObject({ maxRetries: 0 });
  });

  test.each(['gpt-image-1', 'gpt-image-1.5'])(
    'maps legacy explicit image model %s before the provider call',
    async model => {
      const provider = new OpenAIProvider('sk-test');
      const generate = mock(async (_body: Record<string, unknown>) => ({
        data: [{ b64_json: 'AQID' }]
      }));
      (provider as any).client = { images: { generate } };
      const result = await provider.generateImage('draw cat', { model });
      expect(generate.mock.calls[0]?.[0].model).toBe('gpt-image-2.5-flare');
      expect(result.model).toBe('gpt-image-2.5-flare');
    }
  );

  test('uses Flare for edits without unverified input fidelity', async () => {
    const provider = new OpenAIProvider('sk-test');
    const edit = mock(async (_body: Record<string, unknown>) => ({
      data: [{ b64_json: 'BAUG' }]
    }));
    (provider as any).client = {
      images: { edit },
      moderations: { create: async () => ({ results: [{ flagged: false }] }) }
    };
    await provider.generateImage('make blue', {
      referenceImages: ['data:image/png;base64,aGVsbG8='],
      size: '1024x1536',
      quality: 'medium'
    });
    const body = edit.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body).toMatchObject({
      model: 'gpt-image-2.5-flare',
      size: '1024x1536',
      quality: 'medium'
    });
    expect(body).not.toHaveProperty('input_fidelity');
  });
  test('sends bounded reference files to Images edits with retries disabled', async () => {
    const provider = new OpenAIProvider('sk-test');
    const edit = mock(async (_body: unknown, _options?: unknown) => ({
      data: [{ b64_json: 'BAUG' }]
    }));
    (provider as any).client = {
      images: { edit },
      moderations: { create: async () => ({ results: [{ flagged: false }] }) }
    };
    const result = await provider.generateImage('make blue', {
      referenceImages: ['data:image/png;base64,aGVsbG8=']
    });
    expect(result.url).toBe('data:image/png;base64,BAUG');
    expect(edit.mock.calls[0]?.[0]).toMatchObject({ prompt: 'make blue', n: 1 });
    expect(edit.mock.calls[0]?.[1]).toMatchObject({ maxRetries: 0 });
  });
  test('caller cancellation during reference moderation prevents image dispatch', async () => {
    const caller = new AbortController();
    const provider = new OpenAIProvider('sk-test');
    const edit = mock();
    let observed: AbortSignal | undefined;
    (provider as any).client = {
      images: { edit },
      moderations: {
        create: async (_: unknown, { signal }: { signal: AbortSignal }) => {
          observed = signal;
          caller.abort();
          signal.throwIfAborted();
          return { results: [{ flagged: false }] };
        }
      }
    };
    await expect(
      provider.generateImage('make blue', {
        referenceImages: ['data:image/png;base64,aGVsbG8='],
        signal: caller.signal
      })
    ).rejects.toThrow();
    expect(observed?.aborted).toBe(true);
    expect(edit).not.toHaveBeenCalled();
  });
  test('keeps the image preparation deadline when the caller supplies a signal', async () => {
    const caller = new AbortController();
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const provider = new OpenAIProvider('sk-test');
    const moderationSignals: AbortSignal[] = [];
    const edit = mock(async () => ({ data: [{ b64_json: 'BAUG' }] }));
    (provider as any).client = {
      images: { edit },
      moderations: {
        create: async (_body: unknown, options?: { signal?: AbortSignal }) => {
          if (options?.signal) moderationSignals.push(options.signal);
          return { results: [{ flagged: false }] };
        }
      }
    };
    try {
      await provider.generateImage('make blue', {
        referenceImages: ['data:image/png;base64,aGVsbG8='],
        signal: caller.signal
      });
      const referenceSignal = moderationSignals[0];
      expect(timeout.mock.calls.filter(call => call[0] === 180_000)).toHaveLength(2);
      expect(referenceSignal).toBeDefined();
      expect(referenceSignal).not.toBe(caller.signal);
      deadline.abort();
      expect(referenceSignal?.aborted).toBe(true);
      expect(caller.signal.aborted).toBe(false);
    } finally {
      timeout.mockRestore();
    }
  });
  test.each(['gpt-image-1', 'gpt-image-1.5', 'gpt-image-2', 'gpt-image-2.5-flare'])(
    'rejects unsupported input fidelity before any edit call: %s',
    async model => {
      const provider = new OpenAIProvider('sk-test');
      const edit = mock(async (_body: unknown) => ({ data: [{ b64_json: 'BAUG' }] }));
      (provider as any).client = {
        images: { edit },
        moderations: { create: async () => ({ results: [{ flagged: false }] }) }
      };
      await expect(
        provider.generateImage('make blue', {
          model,
          inputFidelity: 'high',
          referenceImages: ['data:image/png;base64,aGVsbG8=']
        })
      ).rejects.toThrow('does not support the requested input fidelity');
      expect(edit).not.toHaveBeenCalled();
    }
  );
  test('forwards low input fidelity on the resolved image mini model', async () => {
    const provider = new OpenAIProvider('sk-test');
    const edit = mock(async (_body: unknown) => ({ data: [{ b64_json: 'BAUG' }] }));
    (provider as any).client = {
      images: { edit },
      moderations: { create: async () => ({ results: [{ flagged: false }] }) }
    };
    await provider.generateImage('make blue', {
      model: 'gpt-image-1-mini',
      inputFidelity: 'low',
      referenceImages: ['data:image/png;base64,aGVsbG8=']
    });
    expect(edit.mock.calls[0]?.[0]).toMatchObject({
      model: 'gpt-image-1-mini',
      input_fidelity: 'low'
    });
  });
  test('does not submit unsafe reference URLs or retry ambiguous provider failures', async () => {
    const provider = new OpenAIProvider('sk-test');
    const edit = mock(async () => {
      throw new Error('timeout');
    });
    (provider as any).client = {
      images: { edit },
      moderations: { create: async () => ({ results: [{ flagged: false }] }) }
    };
    await expect(
      provider.generateImage('edit', { referenceImages: ['http://127.0.0.1/secret'] })
    ).rejects.toThrow('Unable to safely fetch the reference image.');
    expect(edit).not.toHaveBeenCalled();
    await expect(
      provider.generateImage('edit', { referenceImages: ['data:image/png;base64,aGVsbG8='] })
    ).rejects.toThrow('provider request failed');
    expect(edit).toHaveBeenCalledTimes(1);
  });
});

describe('OpenAIProvider.generateText Responses contract', () => {
  function setup(response: Record<string, unknown> = {}) {
    const provider = new OpenAIProvider('sk-test');
    const create = mock(async (_body: Record<string, unknown>, _options?: unknown) => ({
      status: 'completed',
      model: 'text-model',
      output_text: 'hello',
      output: [],
      ...response
    }));
    (provider as any).client = { responses: { create } };
    return { provider, create };
  }

  test('uses the constructor default with omitted reasoning and no sampling parameter', async () => {
    const { provider, create } = setup();
    await provider.generateText([{ role: 'user', content: 'hello' }], { temperature: 0.7 });
    expect(create.mock.calls[0]?.[0]).toMatchObject({ model: 'gpt-6-luna' });
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('reasoning');
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('reasoning_effort');
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('temperature');
  });

  test('preserves constructor and per-request model overrides', async () => {
    const { create } = setup();
    const provider = new OpenAIProvider('sk-test', 'configured-model');
    (provider as any).client = { responses: { create } };
    await provider.generateText([]);
    await provider.generateText([], { model: 'request-model' });
    expect(create.mock.calls.map(call => call[0].model)).toEqual([
      'configured-model',
      'request-model'
    ]);
  });

  test.each([
    [2000, 'low'],
    [2001, 'medium'],
    [6000, 'medium'],
    [6001, 'high'],
    [12000, 'high'],
    [12001, 'xhigh']
  ] as const)(
    'preserves reasoning budget %s and the smaller output cap',
    async (budget, effort) => {
      const { provider, create } = setup();
      await provider.generateText([], {
        reasoning: { type: 'budgeted', budget },
        maxTokens: 1500,
        temperature: 0.8
      });
      expect(create.mock.calls[0]?.[0]).toMatchObject({
        reasoning: { effort },
        max_output_tokens: 1500
      });
      expect(create.mock.calls[0]?.[0]).not.toHaveProperty('temperature');
      expect(create.mock.calls[0]?.[0]).not.toHaveProperty('reasoning_effort');
    }
  );

  test('maps enabled reasoning to medium without changing its output cap', async () => {
    const { provider, create } = setup();
    await provider.generateText([], {
      reasoning: { type: 'enabled' },
      maxTokens: 800,
      temperature: 0.8
    });
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      reasoning: { effort: 'medium' },
      max_output_tokens: 800
    });
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('temperature');
  });

  test('preserves roles without server conversation state or implicit tools', async () => {
    const { provider, create } = setup();
    const messages = [
      { role: 'system' as const, content: 'Be concise' },
      { role: 'assistant' as const, content: 'Earlier answer' },
      { role: 'user' as const, content: 'Continue' }
    ];
    const signal = new AbortController().signal;
    const result = await provider.generateText(messages, { model: 'text-model', signal });
    expect(create.mock.calls[0]).toEqual([
      {
        model: 'text-model',
        input: messages,
        store: false,
        stream: false
      },
      { signal, maxRetries: 0 }
    ]);
    expect(result.finishReason).toBe('stop');
  });

  test.each([
    [41, 0, 140],
    [0, 101, 140],
    [0, 0, 141]
  ])('rejects impossible OpenAI usage counters (%d, %d, %d)', async (reasoning, cached, total) => {
    const { provider } = setup({
      usage: {
        input_tokens: 100,
        output_tokens: 40,
        total_tokens: total,
        output_tokens_details: { reasoning_tokens: reasoning },
        input_tokens_details: { cached_tokens: cached }
      }
    });
    const result = await provider.generateText([], { maxTokens: 100 });
    expect(result.usage).toBeUndefined();
    expect(result.usageAnomaly?.reason).toBe('invalid_counters');
  });

  test('maps reasoning budget and incomplete output without sampling parameters', async () => {
    const { provider, create } = setup({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        input_tokens_details: { cached_tokens: 3 },
        output_tokens_details: { reasoning_tokens: 2 }
      }
    });
    const result = await provider.generateText([{ role: 'user', content: 'test' }], {
      reasoning: { type: 'budgeted', budget: 5000 },
      maxTokens: 12000,
      temperature: 0.6
    });
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      reasoning: { effort: 'medium' },
      max_output_tokens: 5000
    });
    expect(create.mock.calls[0]?.[0].temperature).toBeUndefined();
    expect(result.finishReason).toBe('length');
    expect(result.providerFinishReason).toBe('max_output_tokens');
    expect(result.effectiveOutputTokenLimit).toBe(5000);
    expect(result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 3,
      reasoningTokens: 2
    });
  });

  test('supports explicit nonreasoning sampling and caps output', async () => {
    const { provider, create } = setup();
    await provider.generateText([], {
      reasoning: { effort: 'none' },
      temperature: 0.6,
      maxTokens: 50000
    });
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      reasoning: { effort: 'none' },
      temperature: 0.6,
      max_output_tokens: 16000
    });
  });

  test('preserves refusals as content-filter results for canonical safety handling', async () => {
    const { provider } = setup({
      output_text: '',
      output: [
        { type: 'message', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] }
      ]
    });
    const result = await provider.generateText([]);
    expect(result.content).toBe('I cannot help with that.');
    expect(result.finishReason).toBe('content_filter');
  });

  test('does not accept failed, cancelled, pending or empty responses', async () => {
    for (const status of ['failed', 'cancelled', 'queued', 'in_progress']) {
      await expect(setup({ status }).provider.generateText([])).rejects.toThrow();
    }
    await expect(setup({ output_text: '' }).provider.generateText([])).rejects.toThrow();
  });
});

describe('OpenAI response phases', () => {
  test('delivers final text without SDK-concatenated commentary', async () => {
    const { default: OpenAI } = await import('openai');
    const provider = new OpenAIProvider('sk-test');
    (provider as any).client = new OpenAI({
      apiKey: 'sk-test',
      fetch: async () =>
        new Response(
          JSON.stringify({
            status: 'completed',
            model: 'text-model',
            output: [
              {
                type: 'message',
                phase: 'commentary',
                content: [{ type: 'output_text', text: 'I will explain.' }]
              },
              {
                type: 'message',
                phase: 'final_answer',
                content: [{ type: 'output_text', text: 'Echo. Echo.' }]
              }
            ]
          }),
          { headers: { 'content-type': 'application/json' } }
        )
    });
    expect((await provider.generateText([])).content).toBe('Echo. Echo.');
  });

  test('does not deliver commentary when no final answer exists', async () => {
    const provider = new OpenAIProvider('sk-test');
    (provider as any).client = {
      responses: {
        create: async () => ({
          status: 'completed',
          model: 'text-model',
          output_text: 'Still working.',
          output: [
            {
              type: 'message',
              phase: 'commentary',
              content: [{ type: 'output_text', text: 'Still working.' }]
            }
          ]
        })
      }
    };
    await expect(provider.generateText([])).rejects.toThrow('No response');
  });
});

describe('OpenAIProvider vision model contract', () => {
  test('preserves image input, completion caps and explicit model overrides', async () => {
    const provider = new OpenAIProvider('sk-test');
    const create = mock(async (_body: Record<string, unknown>) => ({
      choices: [{ message: { content: 'a blue square' } }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
    }));
    (provider as any).client = {
      chat: { completions: { create } },
      moderations: { create: async () => ({ results: [{ flagged: false }] }) }
    };
    await provider.analyzeImage('data:image/png;base64,AQID', 'Describe');
    const result = await provider.analyzeImage('data:image/png;base64,AQID', 'Describe', {
      model: 'vision-override',
      maxTokens: 700
    });
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      model: 'gpt-6-luna',
      max_completion_tokens: 500
    });
    expect(create.mock.calls[1]?.[0]).toMatchObject({
      model: 'vision-override',
      max_completion_tokens: 700,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }
          ]
        }
      ]
    });
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 4, totalTokens: 14 });
  });
});

describe('OpenAI user-supplied image admission', () => {
  test.each(['vision', 'edit'] as const)(
    'screens fetched bytes before %s, withholds flagged and unavailable decisions',
    async path => {
      const url = 'https://example.invalid/synthetic-attachment.png';
      const download = spyOn(mediaDownload, 'downloadMedia').mockResolvedValue({
        contentType: 'image/png',
        bytes: Buffer.from([1, 2, 3])
      });
      try {
        for (const flagged of [true, undefined, false]) {
          const provider = new OpenAIProvider('fixture');
          const moderate = mock(async () => ({ results: [{ flagged }] }));
          const create = mock(async (_request: any) => ({
            choices: [{ message: { content: 'fixture' } }]
          }));
          const edit = mock(async (_request: any) => ({ data: [{ b64_json: 'AQID' }] }));
          (provider as any).client = {
            moderations: { create: moderate },
            chat: { completions: { create } },
            images: { edit }
          };
          const run = () =>
            path === 'vision'
              ? provider.analyzeImage(url, 'describe')
              : provider.generateImage('draw', { referenceImages: [url] });
          if (flagged === false) {
            await run();
            if (path === 'vision')
              expect(create.mock.calls[0]?.[0].messages[0].content[1].image_url.url).toBe(
                'data:image/png;base64,AQID'
              );
            else
              expect(new Uint8Array(await edit.mock.calls[0]?.[0].image[0].arrayBuffer())).toEqual(
                new Uint8Array([1, 2, 3])
              );
          } else {
            await expect(run()).rejects.toThrow(
              flagged === true
                ? 'The image did not pass safety checks.'
                : 'Image safety checks are temporarily unavailable.'
            );
            expect(create).not.toHaveBeenCalled();
            expect(edit).not.toHaveBeenCalled();
          }
          expect(moderate).toHaveBeenCalledWith(
            {
              model: 'omni-moderation-latest',
              input: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }]
            },
            expect.objectContaining({ maxRetries: 0 })
          );
        }
      } finally {
        download.mockRestore();
      }
    }
  );
});
