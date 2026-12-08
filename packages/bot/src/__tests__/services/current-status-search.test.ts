import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { GuildMember } from 'discord.js';
import { RateLimiter } from '@silo/core';
import {
  createCurrentStatusSearch,
  currentStatusSearchQuery,
  isCurrentStatusSearchRequest,
  ownPriorUserTexts
} from '../../services/current-status-search';

beforeEach(() => {
  spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(async () => Response.json({}), { preconnect: fetch.preconnect })
  );
});
afterEach(() => mock.restore());

const topic = 'Has Sample Game released yet?';
const sourced = {
  content: 'The official release page lists the current status.',
  citations: [{ url: 'https://example.org/releases/sample-game' }],
  searchCalls: 1,
  model: 'fixture-search-model',
  requestedModel: 'configured-search-fixture',
  usage: { promptTokens: 25, completionTokens: 40, totalTokens: 65 }
};

function fixture(
  options: {
    enabled?: boolean;
    response?: typeof sourced;
    urlPolicy?: { allowlistDomains?: string[]; safeBrowsingApiKey?: string };
    providerError?: Error;
    shutdownSignal?: AbortSignal;
    limiter?: RateLimiter;
  } = {}
) {
  const member = Object.assign(Object.create(GuildMember.prototype), {
    user: { id: 'user' },
    guild: { id: 'guild' }
  }) as GuildMember;
  const searchWeb = mock(
    async (_query: string, _options?: { maxResults?: number; signal?: AbortSignal }) => {
      if (options.providerError) throw options.providerError;
      return options.response ?? sourced;
    }
  );
  const registry = {
    getWebSearchProvider: mock((name: string) =>
      name === 'openai' ? { name: 'openai', searchWeb } : null
    )
  };
  const getRateLimits = mock(async () => ({ search: 3 }));
  const moderate = mock(async ({ prompt }: { prompt: string }) => ({
    allowed: true,
    processedPrompt: prompt
  }));
  const evaluate = mock(async () => ({ failed: false, action: 'allow' }));
  const executeReserved = mock(async (params: any) => {
    await params.beforeAttempt();
    const value = await params.execute();
    params.getActualAmount();
    return { allowed: true, value };
  });
  const logUsage = mock(async (_event: object) => {});
  const lookup = createCurrentStatusSearch({
    registry: registry as any,
    quota: { executeReserved } as any,
    permissions: { getRateLimits } as any,
    enabled: options.enabled ?? true,
    urlPolicy: { safeBrowsingApiKey: 'synthetic-fixture', ...options.urlPolicy },
    limiter: options.limiter,
    shutdownSignal: options.shutdownSignal,
    logUsage,
    moderate: moderate as any,
    evaluate: evaluate as any
  });
  const input = {
    currentText: topic,
    priorUserTexts: [] as string[],
    guildId: 'guild',
    userId: 'user',
    messageId: 'message-1',
    member
  };
  return {
    lookup,
    input,
    searchWeb,
    registry,
    getRateLimits,
    moderate,
    evaluate,
    executeReserved,
    logUsage
  };
}

describe('bounded current-status search', () => {
  test('honors search allowance already consumed by a slash command', async () => {
    const limiter = new RateLimiter(1);
    const { lookup, input, executeReserved, searchWeb } = fixture({ limiter });
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(limiter.check('guild:user', 3).allowed).toBe(true);
    }
    expect(await lookup(input)).toMatchObject({ searched: false });
    expect(executeReserved).not.toHaveBeenCalled();
    expect(searchWeb).not.toHaveBeenCalled();
  });
  test('returns the fallback when shutdown interrupts a stalled rate-limit lookup', async () => {
    const shutdown = new AbortController();
    const { lookup, input, getRateLimits, executeReserved, searchWeb } = fixture({
      shutdownSignal: shutdown.signal
    });
    getRateLimits.mockImplementation(() => new Promise(() => {}));
    const result = lookup(input);
    expect(getRateLimits).toHaveBeenCalledTimes(1);
    shutdown.abort();
    expect(await result).toMatchObject({
      searched: false,
      content: expect.stringContaining('verify')
    });
    expect(executeReserved).not.toHaveBeenCalled();
    expect(searchWeb).not.toHaveBeenCalled();
  });

  test('resolves a repeated recheck from a prior user topic, not an assistant claim', () => {
    expect(currentStatusSearchQuery(topic, [])).toBe(topic);
    expect(currentStatusSearchQuery('Please check again.', [topic, 'Check again.'])).toBe(topic);
    expect(currentStatusSearchQuery('Check again.', ['Tell me about the 2004 launch'])).toBeNull();
    expect(currentStatusSearchQuery('Tell me a story about Sample Game', [topic])).toBeNull();
    expect(currentStatusSearchQuery('Check again.', [])).toBeNull();
    expect(
      currentStatusSearchQuery('Check again.', [topic, 'What is 2 + 2?', 'Check again.'])
    ).toBeNull();
    expect(currentStatusSearchQuery('Is it available yet?', [topic])).toBe(
      `Prior topic: ${topic}\nFollow-up: Is it available yet?`
    );
    expect(currentStatusSearchQuery('Is it available yet?', [])).toBeNull();
    const namedVersion = 'Is this current version of Firefox still supported?';
    expect(currentStatusSearchQuery(namedVersion, [])).toBe(namedVersion);
    expect(currentStatusSearchQuery(namedVersion, ['Explain JavaScript closures.'])).toBe(
      namedVersion
    );
    const versions = 'What is the latest version of Product X?';
    expect(currentStatusSearchQuery('Is that the latest version?', [versions])).toBe(
      `Prior topic: ${versions}\nFollow-up: Is that the latest version?`
    );
    const tooLong = `What is the latest version of Product X? ${'context '.repeat(225)}`;
    expect(isCurrentStatusSearchRequest(tooLong, [])).toBe(true);
    expect(currentStatusSearchQuery(tooLong, [])).toBeNull();
    expect(currentStatusSearchQuery('Is this available now?', [])).toBeNull();
    for (const followup of [
      'Has this been released yet?',
      'Is this no longer available now?',
      'Has this not already been launched yet?',
      'Is this actually still available now?',
      'Is it true that it is available now?',
      'Is it true that this is not available now?',
      'Has it been confirmed that they are available now?',
      'Is it confirmed to be available now?'
    ]) {
      expect(currentStatusSearchQuery(followup, [topic])).toBe(
        `Prior topic: ${topic}\nFollow-up: ${followup}`
      );
    }
    for (const followup of ['Is it out?', 'Did that launch?', 'Did it release?']) {
      expect(currentStatusSearchQuery(followup, [])).toBeNull();
      expect(currentStatusSearchQuery(followup, [topic])).toBe(
        `Prior topic: ${topic}\nFollow-up: ${followup}`
      );
    }
    expect(
      currentStatusSearchQuery('Did it launch before Product Y launched?', [topic])
    ).toBeNull();
    expect(currentStatusSearchQuery('Was It Released Before Windows?', [topic])).toBeNull();
    expect(currentStatusSearchQuery('Has Product X launched already?', [])).toBe(
      'Has Product X launched already?'
    );
    expect(currentStatusSearchQuery('Is this a good idea?', [topic])).toBeNull();
    const explicit = 'Is this new Firefox release available now?';
    expect(currentStatusSearchQuery(explicit, [])).toBe(explicit);
    const embedded = 'Is it true that ExampleOS 5 is available now?';
    expect(currentStatusSearchQuery(embedded, [])).toBe(embedded);
    expect(currentStatusSearchQuery(embedded, [topic])).toBe(embedded);
    const namedDemonstrative = 'Is it true that this new Firefox release is available now?';
    expect(currentStatusSearchQuery(namedDemonstrative, [topic])).toBe(namedDemonstrative);
    expect(currentStatusSearchQuery('Is it true that it is available now?', [])).toBeNull();
    const canadaQuestion = 'Is it available now in Canada?';
    const betaQuestion = 'Is it available yet for beta users?';
    expect(
      currentStatusSearchQuery('Check again.', [
        topic,
        canadaQuestion,
        'Check again.',
        betaQuestion
      ])
    ).toBe(`Prior topic: ${topic}\nFollow-up: ${canadaQuestion}\nFollow-up: ${betaQuestion}`);
    expect(
      currentStatusSearchQuery('Check again.', [topic, canadaQuestion, 'What is 2 + 2?'])
    ).toBeNull();
    expect(
      currentStatusSearchQuery('Check again.', [topic, ...Array(80).fill(canadaQuestion)])
    ).toBeNull();
    expect(currentStatusSearchQuery('Has Sample Game launched in 2026 yet?', [])).toBe(
      'Has Sample Game launched in 2026 yet?'
    );
    expect(
      currentStatusSearchQuery('What was the latest Sample Game release in 2020?', [])
    ).toBeNull();
    expect(
      ownPriorUserTexts(
        [
          { role: 'user', userId: 'other', content: 'Has Other Game released yet?' },
          { role: 'assistant', userId: 'user', content: 'Has Fake Game released yet?' },
          { role: 'user', userId: 'user', content: topic }
        ],
        'user'
      )
    ).toEqual([topic]);
  });

  test('keeps an explicit translation request out of status search', () => {
    expect(
      currentStatusSearchQuery('Translate "Is Product X available now?" into French.', [topic])
    ).toBeNull();
  });

  test('resolves a demonstrative release follow-up against the previous subject', () => {
    const followup = 'Has that come out yet?';
    expect(currentStatusSearchQuery(followup, [topic])).toBe(
      `Prior topic: ${topic}\nFollow-up: ${followup}`
    );
    expect(currentStatusSearchQuery(followup, [])).toBeNull();
    const named = 'Has that new ExampleOS 5 update come out yet?';
    expect(currentStatusSearchQuery(named, [topic])).toBe(named);
  });

  test('searches explicit embedded subjects without using conversation history', () => {
    const explicit = 'Is it possible that ExampleOS 5 is available now?';
    expect(currentStatusSearchQuery(explicit, [])).toBe(explicit);
    expect(currentStatusSearchQuery(explicit, [topic])).toBe(explicit);
    const dependent = 'Is it possible that it is available now?';
    expect(currentStatusSearchQuery(dependent, [])).toBeNull();
    expect(currentStatusSearchQuery(dependent, [topic])).toBe(
      `Prior topic: ${topic}\nFollow-up: ${dependent}`
    );
  });

  test('carries an outage topic into a demonstrative follow-up', () => {
    const outage = 'Is Discord down now?';
    const followup = 'Is that down now?';
    expect(currentStatusSearchQuery(followup, [outage])).toBe(
      `Prior topic: ${outage}\nFollow-up: ${followup}`
    );
    expect(currentStatusSearchQuery(followup, [])).toBeNull();
    expect(currentStatusSearchQuery('Is that game down now?', [outage])).toBe(
      'Is that game down now?'
    );
    expect(currentStatusSearchQuery('Is that down payment covered?', [outage])).toBeNull();
  });

  test('returns the fallback when quota admission or settlement outlives shutdown', async () => {
    const shutdown = new AbortController();
    const f = fixture({ shutdownSignal: shutdown.signal });
    const { promise: reachedQuota, resolve } = Promise.withResolvers<void>();
    f.executeReserved.mockImplementation(async () => {
      resolve();
      return new Promise(() => {});
    });
    const result = f.lookup(f.input);
    await reachedQuota;
    shutdown.abort();
    expect((await result).searched).toBeFalse();
    expect(f.searchWeb).not.toHaveBeenCalled();
  });

  test('returns a cited answer only after a bounded provider call, quota and final safety', async () => {
    const f = fixture({
      response: { ...sourced, content: '@everyone The official page lists the current status.' }
    });
    const result = await f.lookup(f.input);
    expect(result.searched).toBe(true);
    expect(result.content).toContain('https://example.org/releases/sample-game');
    expect(result.content).not.toContain('@everyone');
    expect(f.searchWeb).toHaveBeenCalledTimes(1);
    expect(f.searchWeb.mock.calls[0]?.[1]).toMatchObject({ maxResults: 3 });
    expect(f.executeReserved.mock.calls[0]?.[0]).toMatchObject({
      operationKey: 'discord:message-1:current-status-search',
      requestedAmount: 1200,
      usageType: 'text_tokens'
    });
    expect(f.moderate).toHaveBeenCalledTimes(1);
    expect(f.evaluate).toHaveBeenCalledTimes(1);
    expect(f.logUsage).toHaveBeenCalledTimes(1);
    expect(f.logUsage).toHaveBeenCalledWith({
      guildId: 'guild',
      userId: 'user',
      eventType: 'provider_usage',
      command: 'current-status-search',
      provider: 'openai',
      model: 'fixture-search-model',
      inputTokens: 25,
      outputTokens: 40,
      tokensUsed: 65,
      metadata: { requestedModel: 'configured-search-fixture' },
      success: true
    });
  });

  test('contextual recheck sends the prior topic as query', async () => {
    const f = fixture();
    await f.lookup({ ...f.input, currentText: 'Please check again.', priorUserTexts: [topic] });
    expect(f.searchWeb.mock.calls[0]?.[0]).toContain(topic);
    expect(f.searchWeb.mock.calls[0]?.[0]).not.toContain('Please check again.');
  });

  test.each([
    { label: 'no fresh tool call', response: { ...sourced, searchCalls: 0 } },
    { label: 'no citation', response: { ...sourced, citations: [] } },
    { label: 'refusal', response: { ...sourced, refused: true } }
  ])('qualifies $label without a fabricated status', async ({ response }) => {
    const f = fixture({ response: response as typeof sourced });
    const result = await f.lookup(f.input);
    expect(result.content).toContain('can’t verify');
    expect(result.content).not.toContain('official release page');
    expect(f.evaluate).not.toHaveBeenCalled();
  });

  test('qualifies a conflicting sourced result instead of resolving it from memory', async () => {
    const f = fixture({
      response: { ...sourced, content: 'Sources conflict about the release status.' }
    });
    const result = await f.lookup(f.input);
    expect(result.content).toContain('Sources conflict');
    expect(result.content).toContain('check their publication dates');
  });

  test('keeps a long sourced reply within Discord limits without dropping citations', async () => {
    const f = fixture({ response: { ...sourced, content: 'A'.repeat(3000) } });
    const result = await f.lookup(f.input);
    expect(result.content.length).toBeLessThanOrEqual(2000);
    expect(result.content).toContain('https://example.org/releases/sample-game');
    const withNotice = await fixture({
      response: { ...sourced, content: 'A'.repeat(3000) }
    }).lookup({ ...f.input, maxResponseLength: 1700 });
    expect(withNotice.content.length).toBeLessThanOrEqual(1700);
    expect(withNotice.content).toEndWith('<https://example.org/releases/sample-game>');
  });

  test('provider failure and safety denial fail honestly', async () => {
    const failed = fixture({ providerError: new Error('service unavailable') });
    expect((await failed.lookup(failed.input)).content).toContain('can’t verify');
    const denied = fixture();
    denied.evaluate.mockResolvedValue({ failed: true, action: 'block' });
    expect((await denied.lookup(denied.input)).content).toContain('can’t verify');
  });

  test('quota or input denial prevents a provider call and does not claim a search', async () => {
    const quotaDenied = fixture();
    quotaDenied.executeReserved.mockResolvedValue({ allowed: false, value: null });
    expect((await quotaDenied.lookup(quotaDenied.input)).searched).toBe(false);
    expect(quotaDenied.searchWeb).not.toHaveBeenCalled();
    const inputDenied = fixture();
    inputDenied.moderate.mockResolvedValue({ allowed: false, processedPrompt: '' });
    expect((await inputDenied.lookup(inputDenied.input)).searched).toBe(false);
    expect(inputDenied.searchWeb).not.toHaveBeenCalled();
  });

  test('disabled search, normal chat and identity mismatch never reach quota or provider', async () => {
    const disabled = fixture({ enabled: false });
    expect((await disabled.lookup(disabled.input)).searched).toBe(false);
    expect(disabled.executeReserved).not.toHaveBeenCalled();
    const normal = fixture();
    expect(
      (await normal.lookup({ ...normal.input, currentText: 'Tell me a story.' })).searched
    ).toBe(false);
    expect(normal.executeReserved).not.toHaveBeenCalled();
    const wrongGuild = fixture();
    expect(
      (await wrongGuild.lookup({ ...wrongGuild.input, guildId: 'other-guild' })).searched
    ).toBe(false);
    expect(wrongGuild.executeReserved).not.toHaveBeenCalled();
  });
});

test('current status withholds results with no publishable source and retains the provider receipt', async () => {
  const f = fixture({
    urlPolicy: { allowlistDomains: ['docs.example'] },
    response: {
      ...sourced,
      content: 'See [more](https://uncited.example/path).',
      citations: [{ url: 'https://other.example/status' }]
    }
  });
  const result = await f.lookup(f.input);
  expect(result.searched).toBe(true);
  expect(result.content).toContain('verify');
  expect(result.content).not.toContain('https://');
  expect(f.logUsage).toHaveBeenCalledTimes(1);
});

test('conversational search withholds citations without a reputation verdict', async () => {
  const f = fixture({ urlPolicy: { safeBrowsingApiKey: '' } });
  const result = await f.lookup(f.input);
  expect(result.content).toContain('verify');
  expect(result.content).not.toContain('https://');
  expect(result.searched).toBe(false);
  expect(f.executeReserved).not.toHaveBeenCalled();
  expect(f.searchWeb).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
});
