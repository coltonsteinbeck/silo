/**
 * Tests for AdminAdapter cost helpers
 */

import { describe, test, expect, beforeEach } from 'bun:test';
import { createMockPool } from '@silo/core/test-setup';
import { initializeManagedGuildPolicyRegistry } from '../../security/guild-persona-policy';
import { managedPolicyFixture } from '../fixtures/guild-policy';
import { AdminAdapter } from '../../database/admin-adapter';

describe('AdminAdapter cost helpers', () => {
  let pool: ReturnType<typeof createMockPool>;
  let adapter: AdminAdapter;

  beforeEach(() => {
    pool = createMockPool();
    adapter = new AdminAdapter(pool as any);
  });

  test.each([false, true])(
    'redacts URL events before persistence (legacy schema: value) [case %#]',
    async legacy => {
      if (legacy) pool.query.mockRejectedValueOnce({ code: '42703' });
      const target = new URL(
        'https://example.com/private-key?signature=query-secret#fragment-secret'
      );
      target.username = 'user-secret';
      target.password = 'password-secret';
      await adapter.logUrlSecurityEvent({
        guildId: 'guild-a',
        userId: 'user-a',
        action: 'blocked',
        reason: 'redirect_response_blocked',
        domain: 'example.com',
        url: target.toString(),
        metadata: {
          location: '../other-key?signature=redirect-secret#fragment-secret',
          contentLength: 42
        }
      });
      expect(pool.query).toHaveBeenCalledTimes(legacy ? 2 : 1);
      for (const call of pool.query.mock.calls) {
        const values = call[1] as unknown[];
        expect(values[3]).toBe('https://example.com');
        const metadata = JSON.parse(values.at(-1) as string);
        expect(metadata.location).toBe('https://example.com');
        expect(metadata.contentLength).toBe(42);
        const recorded = JSON.stringify(values);
        for (const secret of [
          'user-secret',
          'password-secret',
          'private-key',
          'query-secret',
          'fragment-secret',
          'other-key',
          'redirect-secret'
        ])
          expect(recorded).not.toContain(secret);
      }
    }
  );

  test('invalid URL events never retain raw credential-like strings', async () => {
    await adapter.logUrlSecurityEvent({
      guildId: 'guild-a',
      userId: 'user-a',
      domain: '',
      action: 'blocked',
      reason: 'invalid_url',
      url: 'not-a-url-password-secret',
      metadata: { location: 'invalid-redirect-secret' }
    });
    const recorded = JSON.stringify(pool.query.mock.calls);
    expect(recorded).not.toContain('password-secret');
    expect(recorded).not.toContain('redirect-secret');
  });

  test('feedback preserves message and optional context in the existing schema', async () => {
    await adapter.submitFeedback({
      interactionId: 'interaction-a',
      guildId: 'guild-a',
      userId: 'user-a',
      username: 'tester',
      feedbackType: 'general',
      content: "A user's feedback; SELECT 1;",
      context: 'Additional context'
    });
    const [sql, values] = pool.query.mock.calls[0]!;
    expect(sql).toContain('(guild_id, user_id, feedback_type, message, metadata)');
    expect(sql).not.toContain("A user's feedback");
    expect(values).toEqual([
      'guild-a',
      'user-a',
      'general',
      "A user's feedback; SELECT 1;",
      JSON.stringify({
        username: 'tester',
        context: 'Additional context',
        interactionId: 'interaction-a'
      })
    ]);
  });

  test('calculateEventCost totals token, image, and voice pricing', async () => {
    pool._setQueryResults([
      {
        rows: [
          {
            input_cost_per_1k: 0.01,
            output_cost_per_1k: 0.02,
            image_cost: 0.1,
            voice_cost_per_minute: 0.05
          }
        ],
        rowCount: 1
      }
    ]);

    const cost = await adapter.calculateEventCost({
      provider: 'openai',
      model: 'gpt-4o',
      occurredAt: new Date('2026-10-21T23:30:00-04:00'),
      inputTokens: 1000,
      outputTokens: 500,
      images: 2,
      voiceMinutes: 3
    });

    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0]?.[1]).toEqual(['openai', 'gpt-4o', '2026-10-22']);
    expect(cost).toBeCloseTo(0.37); // 0.01 + 0.01 + 0.2 + 0.15
  });

  test('logEvent stores estimated cost derived from pricing', async () => {
    pool._setQueryResults([
      {
        rows: [
          {
            input_cost_per_1k: 0.002,
            output_cost_per_1k: 0.004,
            image_cost: 0,
            voice_cost_per_minute: 0.05
          }
        ],
        rowCount: 1
      },
      { rows: [], rowCount: 1 }
    ]);

    const event = {
      guildId: 'guild1',
      userId: 'user1',
      eventType: 'command_used',
      command: 'speak',
      provider: 'openai',
      model: 'gpt-mini',
      inputTokens: 1000,
      outputTokens: 2000,
      tokensUsed: 2000,
      durationMs: 120000,
      success: true,
      metadata: null
    } as const;

    await adapter.logEvent(event as any);

    expect(pool.query).toHaveBeenCalledTimes(2);
    const insertCall = pool.query.mock.calls[1]?.[1] as any[] | undefined;
    expect(insertCall).toBeDefined();

    // Parameters: guildId, userId, eventType, command, provider, model, inputTokens, outputTokens, ...
    expect(insertCall?.[0]).toBe('guild1'); // guildId
    expect(insertCall?.[6]).toBe(1000); // inputTokens
    expect(insertCall?.[7]).toBe(2000); // outputTokens
    expect(insertCall?.[10]).toBe(120000); // duration_ms
    expect(insertCall?.[13]).toBeCloseTo(0.11); // estimated_cost_usd (0.002 + 0.008 + 0.1)
  });

  test('missing rates stay unknown while explicit zero rates remain zero', async () => {
    pool._setQueryResults([
      { rows: [], rowCount: 0 },
      { rows: [{ input_cost_per_1k: 0, output_cost_per_1k: 0 }], rowCount: 1 }
    ]);
    const usage = { provider: 'provider', model: 'model', inputTokens: 10 };
    expect(await adapter.calculateEventCost(usage)).toBeNull();
    expect(await adapter.calculateEventCost(usage)).toBe(0);
  });

  test.each([
    ['missing input', [{ input_cost_per_1k: null, output_cost_per_1k: '0.001' }]],
    ['negative input', [{ input_cost_per_1k: '-0.005', output_cost_per_1k: '0.001' }]],
    ['non-finite input', [{ input_cost_per_1k: 'NaN', output_cost_per_1k: '0.001' }]],
    [
      'overlapping rates',
      [
        { input_cost_per_1k: '0.007', output_cost_per_1k: '0.001' },
        { input_cost_per_1k: '0.005', output_cost_per_1k: '0.001' }
      ]
    ]
  ] as const)('does not calculate a cost with %s', async (_scenario, rows) => {
    pool._setQueryResults([{ rows: [...rows], rowCount: rows.length }]);
    expect(
      await adapter.calculateEventCost({
        provider: 'fixture',
        model: 'text',
        inputTokens: 1000,
        outputTokens: 1000
      })
    ).toBeNull();
  });

  test('prices direct image usage by input modality and keeps missing usage unknown', async () => {
    const row = {
      input_cost_per_1k: '0.005',
      image_input_cost_per_1k: '0.008',
      output_cost_per_1k: '0.030',
      image_cost: null
    };
    pool._setQueryResults([
      { rows: [row], rowCount: 1 },
      { rows: [row], rowCount: 1 }
    ]);
    const request = { provider: 'openai', model: 'gpt-image-2.5-flare', images: 1 };
    expect(
      await adapter.calculateEventCost({
        ...request,
        inputTokens: 1100,
        imageInputTokens: 1000,
        outputTokens: 2000
      })
    ).toBeCloseTo(0.0685, 6);
    expect(await adapter.calculateEventCost(request)).toBeNull();
  });

  test('keeps image analytics when pricing fails and narrows metadata counts on read', async () => {
    pool.query.mockRejectedValueOnce(new Error('pricing unavailable'));
    await adapter.logEvent({
      guildId: 'guild-1',
      userId: 'user-1',
      eventType: 'provider_usage',
      command: 'image_generation',
      provider: 'openai',
      model: 'fixture-model',
      imageInputTokens: 0,
      success: true
    });
    expect(pool.query.mock.calls[1]?.[1]?.[13]).toBeNull();
    expect(JSON.parse(String(pool.query.mock.calls[1]?.[1]?.[12]))).toEqual({
      imageInputTokens: 0
    });
    const created_at = new Date().toISOString();
    pool.query.mockResolvedValueOnce({
      rowCount: 2,
      rows: [
        { metadata: { imageInputTokens: 'invalid' }, estimated_cost_usd: null, created_at },
        { metadata: { imageInputTokens: 0 }, estimated_cost_usd: '0.000000', created_at }
      ]
    });
    const events = await adapter.getAnalytics('guild-1', new Date());
    expect(events.map(event => event.imageInputTokens)).toEqual([undefined, 0]);
    expect(events.map(event => event.estimatedCostUsd)).toEqual([undefined, 0]);
  });

  test('keeps measured text usage unpriced when only the requested model is known', async () => {
    await adapter.logEvent({
      guildId: 'guild-1',
      userId: 'user-1',
      eventType: 'message_response',
      provider: 'openai',
      inputTokens: 12,
      outputTokens: 14,
      tokensUsed: 26,
      metadata: { requestedModel: 'requested-text' },
      success: true
    });
    expect(pool.query.mock.calls).toHaveLength(1);
    const values = pool.query.mock.calls[0]?.[1];
    expect(values?.slice(5, 9)).toEqual([null, 12, 14, 26]);
    expect(values?.[13]).toBeNull();
  });

  test('stores an unknown cost when current-status search usage is unavailable', async () => {
    await adapter.logEvent({
      guildId: 'guild-1',
      userId: 'user-1',
      eventType: 'provider_usage',
      command: 'current-status-search',
      provider: 'openai',
      model: 'fixture-model',
      success: true
    });
    expect(pool.query.mock.calls).toHaveLength(1);
    expect(pool.query.mock.calls[0]?.[1]?.[13]).toBeNull();
  });

  test.each(['search', 'current-status-search'])(
    'stores an unknown %s cost when only the requested model is known',
    async command => {
      await adapter.logEvent({
        guildId: 'guild-1',
        userId: 'user-1',
        eventType: 'provider_usage',
        command,
        provider: 'openai',
        inputTokens: 12,
        outputTokens: 14,
        tokensUsed: 26,
        metadata: { requestedModel: 'requested-search' },
        success: true
      });
      expect(pool.query.mock.calls).toHaveLength(1);
      expect(pool.query.mock.calls[0]?.[1]?.[5]).toBeNull();
      expect(pool.query.mock.calls[0]?.[1]?.[13]).toBeNull();
      expect(pool.query.mock.calls[0]?.[1]?.[12]).toBe(
        JSON.stringify({ requestedModel: 'requested-search' })
      );
    }
  );

  test('rejects missing, duplicate or unrelated aggregate rows before writing any summary', async () => {
    for (const ids of [['g1'], ['g1', 'g1'], ['g1', 'other']]) {
      pool.query.mockClear();
      pool._setQueryResults([{ rows: ids.map(guild_id => ({ guild_id })), rowCount: ids.length }]);
      await expect(adapter.upsertGuildCostSummaries(['g1', 'g2'])).rejects.toThrow(
        'guild aggregate'
      );
      expect(pool.query.mock.calls).toHaveLength(1);
    }
  });

  test('single-guild reads keep the equality plan and reject missing rows', async () => {
    pool._setQueryResults([{ rows: [], rowCount: 0 }]);
    await expect(adapter.upsertGuildCostSummary('g1')).rejects.toThrow('guild aggregate');
    expect(pool.query.mock.calls).toHaveLength(1);
    expect(pool.query.mock.calls[0]?.[0]).toContain('WHERE guild_id = $1');
    expect(pool.query.mock.calls[0]?.[1]).toEqual(['g1']);
  });

  test('a short write is a failure, even if the query succeeded', async () => {
    pool._setQueryResults([
      { rows: [{ guild_id: 'g1' }, { guild_id: 'g2' }], rowCount: 2 },
      { rows: [], rowCount: 1 }
    ]);
    await expect(adapter.upsertGuildCostSummaries(['g1', 'g2'])).rejects.toThrow(
      'Incomplete guild summary write'
    );
  });

  test('maps unordered cost rows back to the requested guild and binds every value', async () => {
    pool._setQueryResults([
      {
        rows: [
          {
            guild_id: 'g2',
            input_tokens: '17',
            provider_breakdown: { b: 2 },
            unknown_cost_events: '4'
          },
          {
            guild_id: 'g1',
            input_tokens: '39',
            provider_breakdown: { a: 1 },
            unknown_cost_events: '3'
          }
        ],
        rowCount: 2
      },
      { rows: [], rowCount: 2 }
    ]);
    await adapter.upsertGuildCostSummaries(['g1', 'g2']);
    expect(pool.query.mock.calls).toHaveLength(2);
    expect(pool.query.mock.calls[0]?.[1]).toEqual([['g1', 'g2']]);
    const params = pool.query.mock.calls[1]?.[1] as unknown[];
    expect(params).toEqual([
      'g1',
      expect.any(Date),
      expect.any(Date),
      39,
      0,
      0,
      0,
      0,
      0,
      0,
      '{"a":1}',
      3,
      'g2',
      expect.any(Date),
      expect.any(Date),
      17,
      0,
      0,
      0,
      0,
      0,
      0,
      '{"b":2}',
      4
    ]);
  });

  test('getGuildCostAggregate uses duration_ms for voice minute aggregation', async () => {
    pool._setQueryResults([
      {
        rows: [
          {
            input_tokens: 0,
            output_tokens: 0,
            images: 0,
            total_cost: 0,
            text_cost: 0,
            image_cost: 0,
            voice_cost: 0,
            voice_minutes: 0,
            provider_breakdown: {}
          }
        ],
        rowCount: 1
      }
    ]);

    await adapter.getGuildCostAggregate('guild-1');

    const sql = (pool.query.mock.calls[0]?.[0] || '') as string;
    expect(sql).toContain('duration_ms');
    expect(sql).not.toContain('response_time_ms');
  });

  test('voice editor leaves inheritance intact while runtime falls back to text', async () => {
    const rows = [
      { system_prompt: 'Stored text', voice_system_prompt: null, system_prompt_enabled: true }
    ];
    pool._setQueryResults([
      { rows, rowCount: 1 },
      { rows, rowCount: 1 }
    ]);
    expect(await adapter.getSavedSystemPrompt('guild', true)).toEqual({
      prompt: null,
      enabled: true
    });
    expect(await adapter.getSystemPrompt('guild', true)).toEqual({
      prompt: 'Stored text',
      enabled: true
    });
  });

  test('getServerRuntimeConfig returns config and prompt state from one query', async () => {
    pool._setQueryResults([
      {
        rows: [
          {
            guild_id: 'guild-1',
            default_provider: 'xai',
            auto_thread: true,
            memory_retention_days: 14,
            rate_limit_multiplier: 1,
            features_enabled: { edgyModeEnabled: false },
            channel_configs: {},
            system_prompt: 'Respond like a Roman emperor.',
            voice_system_prompt: 'Speak like a Roman emperor.',
            system_prompt_enabled: false,
            created_at: new Date('2026-01-01T00:00:00Z'),
            updated_at: new Date('2026-01-01T00:00:00Z')
          }
        ],
        rowCount: 1
      }
    ]);

    const result = await adapter.getServerRuntimeConfig('guild-1');

    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(result.serverConfig?.defaultProvider).toBe('xai');
    expect(result.systemPrompt).toEqual({
      prompt: 'Respond like a Roman emperor.',
      enabled: false
    });
  });
});

test('a timed-out quota checkout releases a late pool client without issuing SQL', async () => {
  const checkout = Promise.withResolvers<{ release: () => void; query: () => void }>();
  const calls: string[] = [];
  const client = { release: () => calls.push('release'), query: () => calls.push('query') };
  const admin = new AdminAdapter({ connect: () => checkout.promise } as never);
  await expect(admin.commitQuotaUsage('reservation', 2, 1000, 15)).rejects.toThrow(
    'Quota connection timed out'
  );
  checkout.resolve(client);
  await checkout.promise;
  expect(calls).toEqual(['release']);
});

test('discards an ambiguous admission connection before releasing its new reservation', async () => {
  const actions: string[] = [];
  const lostReply = new Error('quota commit reply lost');
  const client = {
    release: (discard: boolean) => {
      actions.push('discard:' + discard);
    },
    query: async ({ text }: { text: string }) => {
      if (text.includes('reserve_quota_usage')) {
        return { rows: [{ status: 'reserved', allowed: true, idempotency_key: 'reservation' }] };
      }
      if (text === 'COMMIT') throw lostReply;
      if (text === 'ROLLBACK') actions.push('rollback');
      return { rows: [] };
    }
  };
  const recovery = {
    release: () => {},
    query: async ({ values }: { values: string[] }) => {
      actions.push(values.join(' '));
      return { rows: [{ released: true }] };
    }
  };
  let checkouts = 0;
  const adapter = new AdminAdapter({
    connect: async () => (checkouts++ ? recovery : client)
  } as never);
  await expect(
    adapter.reserveQuotaUsage({
      idempotencyKey: 'reservation',
      guildId: 'guild',
      userId: 'user',
      roleTier: 'member',
      resource: 'images',
      requestedAmount: 1,
      minimumAmount: 1
    })
  ).rejects.toBe(lostReply);
  expect(actions).toEqual(['discard:true', 'reservation']);
});

test('shutdown during a voice reservation rolls back before commit', async () => {
  const shutdown = new AbortController();
  const statements: string[] = [];
  const adapter = new AdminAdapter({
    connect: async () => ({
      release: () => {},
      query: async ({ text }: { text: string }) => {
        statements.push(text);
        if (text.includes('reserve_quota_usage')) shutdown.abort();
        return { rows: [] };
      }
    })
  } as never);
  const request = adapter.reserveQuotaUsage({
    idempotencyKey: 'voice-reservation',
    guildId: 'guild',
    userId: 'user',
    roleTier: 'member',
    resource: 'voice_minutes',
    requestedAmount: 10,
    minimumAmount: 1,
    signal: shutdown.signal
  });
  await expect(request).rejects.toThrow('aborted');
  expect(statements).toContain('ROLLBACK');
  expect(statements).not.toContain('COMMIT');
});

test('shutdown during the previous prompt read skips the save and audit write', async () => {
  const shutdown = new AbortController();
  const pool = createMockPool();
  pool.query.mockImplementationOnce(async () => {
    shutdown.abort();
    return { rows: [] } as never;
  });
  const adapter = new AdminAdapter(pool as never);
  await expect(
    adapter.setSystemPrompt('guild', 'synthetic prompt', { signal: shutdown.signal })
  ).rejects.toThrow('aborted');
  expect(pool.query).toHaveBeenCalledTimes(1);
});

test('quota admission sets both local deadlines in the opening round trip', async () => {
  const statements: string[] = [];
  const adapter = new AdminAdapter({
    connect: async () => ({
      release: () => {},
      query: async ({ text }: { text: string }) => {
        statements.push(text);
        return { rows: [{ status: 'reserved', allowed: true }] };
      }
    })
  } as never);
  await adapter.reserveQuotaUsage({
    idempotencyKey: 'input',
    guildId: 'guild',
    userId: 'user',
    roleTier: 'member',
    resource: 'text_tokens',
    requestedAmount: 1,
    minimumAmount: 1
  });
  expect(statements).toHaveLength(3);
  expect(statements[0]).toMatch(
    /BEGIN;\s*SET LOCAL statement_timeout = 5000;\s*SET LOCAL idle_in_transaction_session_timeout = 6000/
  );
  expect(statements[1]).toContain('reserve_quota_usage');
  expect(statements[2]).toBe('COMMIT');
});

test('discard a connection if transaction setup is only partially acknowledged', async () => {
  const discarded: boolean[] = [];
  const adapter = new AdminAdapter({
    connect: async () => ({
      release: (discard: boolean) => discarded.push(discard),
      query: async () => {
        throw new Error('setup failed');
      }
    })
  } as never);
  await expect(
    adapter.reserveQuotaUsage({
      idempotencyKey: 'setup',
      guildId: 'guild',
      userId: 'user',
      roleTier: 'member',
      resource: 'text_tokens',
      requestedAmount: 1,
      minimumAmount: 1
    })
  ).rejects.toThrow('setup failed');
  expect(discarded).toEqual([true]);
});

test('voice clear audits a change only when identical text is not the fallback', async () => {
  const managed = '1'.repeat(18);
  const policy = { ...managedPolicyFixture, customPromptsDisabled: false };
  const pool = createMockPool();
  const adapter = new AdminAdapter(pool as never);
  const changes: unknown[] = [];

  try {
    await initializeManagedGuildPolicyRegistry({
      query: async () => ({ rows: [{ guild_id: managed, policy }] })
    } as never);
    for (const guildId of [managed, '2'.repeat(18)]) {
      pool.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ system_prompt: 'Same', voice_system_prompt: 'Same', system_prompt_enabled: true }]
      });
      pool.query.mockResolvedValueOnce({ rowCount: 1, rows: [] });
      pool.query.mockResolvedValueOnce({ rowCount: 1, rows: [{}] });
      await adapter.setSystemPrompt(guildId, null, { forVoice: true });
      const audit = pool.query.mock.calls.at(-1);
      expect(audit?.[0]).toContain('INSERT INTO audit_logs');
      changes.push(JSON.parse(String(audit?.[1]?.[4])).effectivePromptChanged);
    }
    expect(changes).toEqual([true, false]);
  } finally {
    await initializeManagedGuildPolicyRegistry({ query: async () => ({ rows: [] }) } as never);
  }
});
