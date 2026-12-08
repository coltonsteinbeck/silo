import { describe, expect, mock, spyOn, test } from 'bun:test';
import { OpenAIProvider } from '../../providers/openai';

describe('OpenAIProvider.searchWeb', () => {
  test.each([{ input_tokens: 11, total_tokens: 11 }, null])(
    'keeps incomplete search token usage unknown (%j)',
    async usage => {
      const provider = new OpenAIProvider('sk-test');
      const create = mock(async () => ({
        output_text: 'Answer',
        model: 'reported-search-fixture',
        usage
      }));
      (provider as any).client = { responses: { create } };
      expect((await provider.searchWeb('topic')).usage).toBeUndefined();
    }
  );

  test('anchors relative dates to the request clock while preserving the user query and override', async () => {
    const clock = spyOn(Date.prototype, 'toISOString').mockReturnValue('2026-10-09T22:00:00.000Z');
    try {
      const provider = new OpenAIProvider('sk-test');
      const create = mock(async (_request: Record<string, unknown>) => ({
        output_text: 'No game today.'
      }));
      (provider as any).client = { responses: { create } };
      const result = await provider.searchWeb('who does Alabama football play today?', {
        model: 'explicit-model'
      });
      expect(result.model).toBeUndefined();
      expect(result.requestedModel).toBe('explicit-model');
      const request = create.mock.calls[0]?.[0];
      expect(request?.instructions).toContain('Current UTC date: 2026-10-09.');
      expect(request?.instructions).toContain('Never call a different calendar date today');
      expect(request).toMatchObject({
        input: 'who does Alabama football play today?',
        model: 'explicit-model',
        max_tool_calls: 2,
        max_output_tokens: 1200
      });
    } finally {
      clock.mockRestore();
    }
  });
  test('allows a bounded 20-second transport deadline without SDK retries or more tool calls', async () => {
    const provider = new OpenAIProvider('sk-test');
    const signal = new AbortController().signal;
    const create = mock(
      async (_request: Record<string, unknown>, _options: Record<string, unknown>) => ({
        output_text: 'A sourced answer'
      })
    );
    (provider as any).client = { responses: { create } };
    await provider.searchWeb('A factual question', { signal });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[1]).toEqual({ signal, maxRetries: 0, timeout: 20_000 });
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      max_tool_calls: 2,
      max_output_tokens: 1200,
      store: false
    });
  });
  test('returns output_text with mapped usage and requested model', async () => {
    const provider = new OpenAIProvider('sk-test');
    let requestBody: Record<string, unknown> | undefined;
    const createSpy = mock(async (request: Record<string, unknown>) => {
      requestBody = request;
      return {
        output_text: 'Latest answer',
        model: 'reported-search-fixture',
        usage: {
          input_tokens: 11,
          output_tokens: 7,
          total_tokens: 18
        }
      };
    });

    (provider as any).client = {
      responses: {
        create: createSpy
      }
    };

    const result = await provider.searchWeb('latest news', { model: 'gpt-5.4-search' });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(requestBody?.instructions).toContain('directly supports each claim');
    expect(requestBody?.instructions).toContain('version-specific official release notes');
    expect(requestBody?.instructions).toContain(
      'unsupported or fictional events have no verified winner'
    );
    expect(requestBody).toEqual({
      model: 'gpt-5.4-search',
      input: 'latest news',
      instructions: expect.stringContaining('inline URL citations'),
      tools: [{ type: 'web_search' }],
      tool_choice: 'required',
      max_tool_calls: 2,
      max_output_tokens: 1200,
      store: false
    });
    expect(result).toEqual({
      content: 'Latest answer',
      refused: false,
      searchCalls: undefined,
      citations: [],
      model: 'reported-search-fixture',
      requestedModel: 'gpt-5.4-search',
      usage: {
        promptTokens: 11,
        completionTokens: 7,
        totalTokens: 18
      }
    });
  });

  test('calls responses.create with the SDK client context intact', async () => {
    const provider = new OpenAIProvider('sk-test');
    const responses = {
      expectedContext: true,
      create: mock(async function (
        this: { expectedContext?: boolean },
        _request: Record<string, unknown>
      ) {
        if (!this.expectedContext) {
          throw new Error('lost SDK context');
        }
        return {
          output_text: 'Context-bound answer',
          model: 'gpt-search'
        };
      })
    };

    (provider as any).client = { responses };

    const result = await provider.searchWeb('latest news');

    expect(responses.create).toHaveBeenCalledTimes(1);
    expect(result.content).toBe('Context-bound answer');
  });

  test('builds fallback text and citations from response output and truncates citations', async () => {
    const provider = new OpenAIProvider('sk-test');
    let requestBody: Record<string, unknown> | undefined;
    const createSpy = mock(async (request: Record<string, unknown>) => {
      requestBody = request;
      return {
        output: [
          {
            content: [
              {
                text: 'From ',
                annotations: [
                  {
                    type: 'url_citation',
                    url: 'https://example.com/one',
                    title: 'First source',
                    start_index: 0,
                    end_index: 4
                  },
                  {
                    type: 'url_citation',
                    url: 'https://example.com/two',
                    title: 'Second source',
                    start_index: 5,
                    end_index: 11
                  }
                ]
              },
              {
                text: 'search results'
              }
            ]
          }
        ],
        usage: {
          input_tokens: 4,
          output_tokens: 9,
          total_tokens: 13
        }
      };
    });

    (provider as any).client = {
      responses: {
        create: createSpy
      }
    };

    const result = await provider.searchWeb('query', { maxResults: 1 });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(requestBody).toEqual({
      model: 'gpt-6-luna',
      input: 'query',
      instructions: expect.stringContaining('inline URL citations'),
      tools: [{ type: 'web_search' }],
      tool_choice: 'required',
      max_tool_calls: 2,
      max_output_tokens: 1200,
      store: false
    });
    expect(result.content).toBe('From search results');
    expect(result.citations).toEqual([
      {
        url: 'https://example.com/one',
        title: 'First source',
        startIndex: 0,
        endIndex: 4
      }
    ]);
    expect(result.usage).toEqual({
      promptTokens: 4,
      completionTokens: 9,
      totalTokens: 13
    });
  });

  test('retains empty answers for typed no-evidence handling', async () => {
    const provider = new OpenAIProvider('sk-test');

    (provider as any).client = {
      responses: {
        create: mock(async () => ({
          output: [
            {
              content: [
                {
                  annotations: [
                    {
                      type: 'url_citation',
                      url: 'https://example.com/source',
                      title: 'Source'
                    }
                  ]
                }
              ]
            }
          ]
        }))
      }
    };

    expect((await provider.searchWeb('query')).content).toBe('');
  });

  test('surfaces responses api failures', async () => {
    const provider = new OpenAIProvider('sk-test');

    (provider as any).client = {
      responses: {
        create: mock(async () => {
          throw new Error('responses.create failed');
        })
      }
    };

    await expect(provider.searchWeb('query')).rejects.toThrow('responses.create failed');
  });
});

test('uses only final-answer text and citations when response phases are present', async () => {
  const provider = new OpenAIProvider('sk-test');
  (provider as any).client = {
    responses: {
      create: async () => ({
        output_text: 'Searching.Final answer.',
        output: [
          { type: 'web_search_call' },
          {
            type: 'message',
            phase: 'commentary',
            content: [
              {
                type: 'output_text',
                text: 'Searching.',
                annotations: [{ type: 'url_citation', url: 'https://example.org/interim' }]
              }
            ]
          },
          {
            type: 'message',
            phase: 'final_answer',
            content: [
              {
                type: 'output_text',
                text: 'Final answer.',
                annotations: [
                  {
                    type: 'url_citation',
                    url: 'https://example.org/final',
                    start_index: 0,
                    end_index: 5
                  }
                ]
              }
            ]
          }
        ]
      })
    }
  };
  const result = await provider.searchWeb('question');
  expect(result.content).toBe('Final answer.');
  expect(result.citations).toEqual([
    { url: 'https://example.org/final', title: undefined, startIndex: 0, endIndex: 5 }
  ]);
  expect(result.searchCalls).toBe(1);
});
