import type { LangfuseSpanProcessorParams } from '@langfuse/otel';
import { managedPolicyFixture } from '../fixtures/guild-policy';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mock } from 'bun:test';
import { strict as assert } from 'node:assert';
import type { AnalyticsEvent, TextGenerationResponse } from '@silo/core';
import {
  runDiscordRegression,
  syntheticDiscordId,
  unrelatedMessage
} from './discord-regression.fixture';

// Run with: bun --no-env-file packages/bot/src/__tests__/runtime/offline-startup-smoke.fixture.ts
// This runs the real startBot wiring with fake transports and synthetic configuration.
// It never reads the checkout's environment file or contacts Discord or PostgreSQL.
if (existsSync('/tmp/.env') || existsSync('/.env')) {
  throw new Error('Offline fixture requires an environment-free temporary parent');
}
for (const key of Object.keys(process.env)) delete process.env[key];
const nativeFetch = globalThis.fetch;
let unexpectedFetchCount = 0;
globalThis.fetch = (() => {
  unexpectedFetchCount++;
  throw new Error('Network fetch is forbidden in the offline startup fixture');
}) as unknown as typeof fetch;

const startupMembershipChange = process.argv[2];
const customMode = startupMembershipChange === 'regression-managed-custom';
const managedMode =
  customMode ||
  startupMembershipChange === 'regression-managed-on' ||
  startupMembershipChange === 'regression-managed-off';
const searchEnabled = startupMembershipChange === 'regression-search';
const editedHandoff = startupMembershipChange === 'regression-edited';
const delivery = startupMembershipChange === 'regression-delivery';
const syntheticManagedPolicy = {
  ...managedPolicyFixture,
  customPromptsDisabled: !customMode,
  textModel: 'fixture-text',
  prompt: 'SYNTHETIC_MANAGED_ON',
  promptWithoutContentSafeguards: 'SYNTHETIC_MANAGED_OFF'
};
const regression =
  delivery ||
  startupMembershipChange === 'regression' ||
  searchEnabled ||
  editedHandoff ||
  managedMode;
const changingMembership =
  startupMembershipChange === 'join' || startupMembershipChange === 'leave';
const scoped = changingMembership || regression;
const legacyFailure = startupMembershipChange === 'legacy-failure';
const appId = syntheticDiscordId(1);
const guildId = syntheticDiscordId(2);
const databaseUrl = 'postgresql://fixture:fixture@fixture.invalid/isolated_fixture';
const token = 'synthetic-token-'.repeat(5);
Object.assign(process.env, {
  APP_ENV: 'development',
  NODE_ENV: 'development',
  DISCORD_COMMAND_SYNC_MODE: legacyFailure ? 'legacy' : scoped ? 'guild-only' : 'none',
  DISCORD_CLIENT_ID: appId,
  DISCORD_GUILD_ID: guildId,
  DISCORD_TOKEN: token,
  DATABASE_URL: databaseUrl,
  DB_SSL: 'false',
  ENABLE_VOICE: 'false',
  ENABLE_IMAGES: 'false',
  AGENT_SEARCH_ENABLED: String(searchEnabled),
  LANGFUSE_ENABLED: 'false'
});

// Exercise the installed Langfuse processor and production masking without sending any data.
const captureTraces = startupMembershipChange === 'regression' || editedHandoff || delivery;
const { InMemorySpanExporter } = await import('@opentelemetry/sdk-trace-node');
const exporter = new InMemorySpanExporter();
let flushTraces: (() => Promise<void>) | undefined;
if (captureTraces) {
  process.env.LANGFUSE_PUBLIC_KEY = 'fixture-public';
  process.env.LANGFUSE_SECRET_KEY = 'fixture-secret';
  process.env.LANGFUSE_BASE_URL = 'http://127.0.0.1:1';
  const { LangfuseSpanProcessor } = await import('@langfuse/otel');
  mock.module('@langfuse/otel', () => ({
    LangfuseSpanProcessor: class extends LangfuseSpanProcessor {
      constructor(options: LangfuseSpanProcessorParams) {
        super({ ...options, exporter });
        flushTraces = () => this.forceFlush();
      }
    }
  }));
}

const discord = await import('discord.js');
const SdkClient = discord.Client;
const postgres = await import('pg');
const calls: string[] = [];
const commandWrites: Array<{ route: string; body: Array<{ name: string; type: number }> }> = [];
const claims = new Set<string>();
const persisted: unknown[] = [];
const deletedTurns: unknown[] = [];
const previousRows: Array<Record<string, unknown>> = [];
const modelInputs: unknown[] = [];
const nextTextResponses: Array<TextGenerationResponse | Error> = [];
const analyticsEvents: Array<Omit<AnalyticsEvent, 'id' | 'createdAt'>> = [];
const quotaAccuracy: unknown[][] = [];
let moderationUnavailable = false;

mock.module('pg', () => ({
  ...postgres,
  Client: class {
    constructor() {
      calls.push('postgres-client-mocked');
    }
  }
}));

class FixtureClient extends EventEmitter {
  static latest: FixtureClient | undefined;
  user = { id: appId, tag: 'fixture' };
  guilds = { cache: new discord.Collection([[guildId, { id: guildId }]]) };
  constructor(_options: unknown) {
    super();
    FixtureClient.latest = this;
    calls.push('client-created');
  }
  async login(value: string) {
    assert.equal(value, token);
    calls.push('client-login');
    queueMicrotask(() => this.emit(discord.Events.ClientReady, this));
    return 'synthetic-session';
  }
  destroy() {
    calls.push('client-destroy');
  }
}
class FixtureRest {
  constructor() {
    if (!scoped && !legacyFailure) throw new Error('Discord REST must not be constructed');
  }
  setToken(value: string) {
    assert.equal(value, token);
    return this;
  }
  async put(route: string, { body }: { body: Array<{ name: string; type: number }> }) {
    commandWrites.push({ route, body });
    if (legacyFailure) throw new Error('Synthetic command sync failure');
  }
}
mock.module('discord.js', () => ({ ...discord, Client: FixtureClient, REST: FixtureRest }));

const source = (file: string) => new URL(`../../${file}`, import.meta.url).pathname;
const { PostgresAdapter } = await import(source('database/postgres.ts'));
mock.module(source('database/postgres.ts'), () => ({
  PostgresAdapter: class {
    pool = {
      options: { connectionString: databaseUrl },
      query: async (query: string | { text: string }, values?: unknown[]) => {
        const sql = typeof query === 'string' ? query : query.text;
        if (sql.includes('voice_quota_database_identity'))
          return { rows: [{ database_id: 'fixture-database-identity' }] };
        if (sql.includes('app_private.forget_conversation_messages')) deletedTurns.push(values);
        if (sql.includes('app_private.stage_discord_message_deletions')) {
          return { rows: (values?.[2] as string[]).map(message_id => ({ message_id })) };
        }
        if (!sql.includes('INSERT INTO assistant_message_ingress')) return { rows: [] };
        const id = String(values?.[0]);
        if (claims.has(id)) return { rows: [], rowCount: 0 };
        claims.add(id);
        return { rows: [{ message_id: id }], rowCount: 1 };
      }
    };
    constructor(value: string) {
      assert.equal(value, databaseUrl);
      calls.push('database-adapter-created');
    }
    async connect() {
      calls.push('database-connect-mocked');
    }
    getLastMigrationSummary() {
      return null;
    }
    claimAssistantMessage(
      message: Parameters<typeof PostgresAdapter.prototype.claimAssistantMessage>[0]
    ) {
      return PostgresAdapter.prototype.claimAssistantMessage.call(this, message);
    }
    stageDiscordMessageDeletions(guild: string, channel: string, ids: string[]) {
      return PostgresAdapter.prototype.stageDiscordMessageDeletions.call(this, guild, channel, ids);
    }
    listPendingDiscordMessageDeletions(guild?: string) {
      return PostgresAdapter.prototype.listPendingDiscordMessageDeletions.call(this, guild);
    }
    forgetConversationMessages(guild: string, channel: string, ids: string[]) {
      return PostgresAdapter.prototype.forgetConversationMessages.call(this, guild, channel, ids);
    }
    async getPromptContext(query: { replyToMessageId?: string }) {
      if (query.replyToMessageId && previousRows.length)
        return {
          messages: [...previousRows],
          scope: 'reply_chain',
          selectedTurnCount: 1,
          excludedTurnCount: 0,
          exclusionReasons: {}
        };
      return {
        messages: [],
        scope: 'none',
        selectedTurnCount: 0,
        excludedTurnCount: 0,
        exclusionReasons: []
      };
    }
    async storeConversationTurn(turn: unknown) {
      persisted.push(turn);
    }
  }
}));
mock.module(source('runtime/leader-lease.ts'), () => ({
  RuntimeLeaderLease: class {
    static async acquire(_client: unknown, value: string) {
      assert.equal(value, appId);
      calls.push('leader-lease-mocked');
      return {
        verify: async () => {
          calls.push('leader-lease-verify');
          return true;
        },
        isHeld: () => true,
        release: async () => {}
      };
    }
  }
}));
mock.module(source('runtime/process-lock.ts'), () => ({
  acquireProcessLock: () => {
    calls.push('process-lock-mocked');
    return () => {};
  }
}));
mock.module(source('health/server.ts'), () => ({
  HealthServer: class {
    async start() {
      calls.push('health-start-mocked');
    }
    async stop() {}
    async notifyShutdown() {}
    async watchDiscordRecovery() {
      calls.push('watch-recovery');
    }
  }
}));
mock.module(source('services/cost-aggregator.ts'), () => ({
  CostAggregator: class {
    start() {
      calls.push('cost-start-mocked');
    }
  }
}));
if (regression) {
  Object.assign(process.env, {
    OPENAI_API_KEY: 'synthetic-key',
    OPENAI_MODERATION_ENABLED: 'true',
    OPENAI_GUARDRAILS_ENABLED: 'false',
    AGENT_GRAPH_MODE: delivery ? 'active' : 'off',
    AGENT_MEDIA_NL_ENABLED: String(delivery)
  });
  const registry = await import(source('providers/registry.ts'));
  const promptSafety = await import(source('security/prompt-safety.ts'));
  promptSafety.setPromptSafetyRuntimeForTests({
    moderationRunner: async (text: string) => {
      if (moderationUnavailable) throw new Error('Fixture moderation unavailable');
      return text === 'Fixture rejected candidate.'
        ? { flaggedCategories: ['harassment'], scores: { harassment: 1 } }
        : { flaggedCategories: [], scores: {} };
    }
  });
  mock.module(source('providers/registry.ts'), () => ({
    ...registry,
    ProviderRegistry: class extends registry.ProviderRegistry {
      getAvailableProviders() {
        return {
          text: ['openai'],
          vision: [],
          image: [],
          video: [],
          webSearch: [],
          embeddings: []
        };
      }
      getWebSearchProvider(name?: string) {
        if (name !== 'openai' || !searchEnabled) return null;
        return {
          name,
          isConfigured: () => true,
          searchWeb: async () => {
            throw new Error('Unexpected web search during offline startup');
          }
        };
      }
      getTextRoute() {
        return {
          options: {
            model: 'fixture-text',
            maxTokens: 100,
            signal:
              delivery && claims.size === 1
                ? AbortSignal.abort(new globalThis.DOMException('Expired', 'TimeoutError'))
                : undefined
          },
          provider: {
            name: 'openai',
            capabilities: { vision: false },
            isConfigured: () => true,
            generateText: async (messages: unknown) => {
              modelInputs.push(messages);
              const next = nextTextResponses.shift();
              if (next instanceof Error) throw next;
              return (
                next ?? {
                  content: 'The chain transfers power.',
                  model: 'fixture-text',
                  usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 }
                }
              );
            }
          }
        };
      }
    }
  }));
  mock.module(source('database/admin-adapter.ts'), () => ({
    AdminAdapter: class {
      async isGuildExempt(id: string) {
        assert.equal(id, guildId);
        return { rateLimitExempt: searchEnabled, quotaExempt: searchEnabled };
      }
      async setServerConfig(input: { guildId: string; autoThread: boolean }) {
        assert.equal(input.guildId, guildId);
        calls.push('auto-thread-set-' + input.autoThread);
      }
      async logAction(input: { guildId: string; action: string; userId: string }) {
        assert.equal(input.guildId, guildId);
        assert.equal(input.userId, syntheticDiscordId(5));
        assert.equal(input.action, 'config_changed');
        calls.push('config-audited');
      }
      async submitFeedback(input: { guildId: string; userId: string; content: string }) {
        assert.equal(input.guildId, guildId);
        assert.equal(input.userId, syntheticDiscordId(4));
        calls.push('feedback-save');
        if (input.content === 'synthetic failure')
          throw new Error('fixture persistence unavailable');
        assert.equal(input.content, 'synthetic recovery');
        calls.push('feedback-saved');
      }
      async getVoiceQuotaDatabaseId() {
        return 'fixture-database-identity';
      }
      async getServerRuntimeConfig(id: string, forVoice = false) {
        assert.equal(id, guildId);
        assert.equal(forVoice, false);
        calls.push('stored-prompt-read');
        return {
          systemPrompt: {
            prompt: managedMode ? 'SYNTHETIC_CUSTOM_OVERRIDE' : null,
            enabled: managedMode
          },
          retainMessagesDays: 7
        };
      }
      async getUserRole() {
        return null;
      }
      async getPatchNotesWebhook() {
        calls.push('patch-notes-status-read');
        return null;
      }
      async logEvent(event: (typeof analyticsEvents)[number]) {
        analyticsEvents.push(event);
      }
    }
  }));
  const { QuotaMiddleware } = await import(source('middleware/quota.ts'));
  mock.module(source('middleware/quota.ts'), () => ({
    QuotaMiddleware: class extends QuotaMiddleware {
      async markForResetNotification() {}
      async checkQuota(...args: unknown[]) {
        if (delivery && claims.size === 1 && args.at(-1) === 0)
          return { allowed: false, remaining: 0, max: 10000 };
        return { allowed: true, remaining: 10000, max: 10000 };
      }
      async estimateResponseTokensWithCap() {
        return 100;
      }
      getChargeableTextTokens() {
        return 6;
      }
      async logAccuracy(...args: unknown[]) {
        quotaAccuracy.push(args);
      }
      async recordUsage() {}
    }
  }));
} else {
  mock.module(source('commands/index.ts'), () => ({
    createCommands: () => new discord.Collection()
  }));
}

const security = await import(source('security/index.ts'));
const sanitizer = security.contentSanitizer;
if (regression) sanitizer.prewarmRuntime = async () => {};
mock.module(source('security/index.ts'), () => ({
  ...security,
  resolveManagedGuildPersonaPolicy: (id: string) =>
    managedMode && id === guildId ? syntheticManagedPolicy : null,
  areGuildSafeguardsEnabled: async () => startupMembershipChange !== 'regression-managed-off',
  guildManager: {
    admitsGuild: async (id: string) => id === guildId,
    acceptWaitlistPromotion: async () => false,
    init: () => calls.push('guild-manager-init-mocked'),
    updateActivity: async () => {},
    setClient: () => calls.push('guild-manager-client-mocked'),
    ensureGuildsRegistered: async () => {
      calls.push('guild-sync-mocked');
      const client = FixtureClient.latest;
      assert(client);
      if (startupMembershipChange === 'join') {
        const otherGuild = { id: 'fixture-other-guild' };
        client.guilds.cache.set(otherGuild.id, otherGuild);
        client.emit(discord.Events.GuildCreate, otherGuild);
      } else if (startupMembershipChange === 'leave') {
        client.guilds.cache.delete(guildId);
        client.emit(discord.Events.GuildDelete, { id: guildId });
      }
      return { synced: 0, skipped: 1 };
    }
  },
  contentSanitizer: regression
    ? sanitizer
    : {
        init: () => calls.push('sanitizer-init-mocked'),
        prewarmRuntime: async () => {}
      },
  inactivityScheduler: {
    init: () => calls.push('scheduler-init-mocked'),
    start: () => calls.push('scheduler-start-mocked')
  },
  initializeManagedGuildPolicyRegistry: async () => calls.push('policy-registry-mocked'),
  prewarmGuardrailsRuntime: async () => calls.push('guardrails-prewarm-mocked')
}));

const intervals: ReturnType<typeof setInterval>[] = [];
const nativeInterval = globalThis.setInterval;
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const interval = nativeInterval(...args);
  interval.unref();
  intervals.push(interval);
  return interval;
}) as typeof setInterval;

const fixtureDirectory = mkdtempSync('/tmp/silo-offline-startup-');
const cleanupDirectory = () => rmSync(fixtureDirectory, { recursive: true, force: true });
process.once('exit', cleanupDirectory);
process.env.SILO_VOICE_QUOTA_DIRECTORY = fixtureDirectory;
process.chdir(fixtureDirectory);

try {
  const { startBot } = await import(source('app.ts'));
  await startBot();
  for (let attempt = 0; attempt < 100 && !calls.includes('client-login'); attempt++) {
    await Bun.sleep(10);
  }
  await Bun.sleep(25);
  assert(FixtureClient.latest, 'fixture client not created');
  if (managedMode) {
    const { initializeGuildSafeguards } = await import(source('security/guild-safeguards.ts'));
    initializeGuildSafeguards(
      {
        query: async () => ({
          rows: [{ enabled: startupMembershipChange !== 'regression-managed-off' }]
        })
      } as never,
      [guildId]
    );
  }
  if (regression) {
    const beforeMessages = calls.length;
    await runDiscordRegression({
      discord,
      SdkClient,
      appClient: FixtureClient.latest,
      appId,
      guildId,
      calls,
      claims,
      persisted,
      deletedTurns,
      previousRows,
      modelInputs,
      nextTextResponses,
      analyticsEvents,
      quotaAccuracy,
      commandWrites,
      editedHandoff,
      searchEnabled,
      managedMode,
      disableModeration: () => {
        moderationUnavailable = true;
      }
    });
    if (managedMode) {
      const reads = calls.slice(beforeMessages).filter(call => call === 'stored-prompt-read');
      assert.equal(reads.length, customMode ? 3 : 0);
    }
    if (captureTraces) {
      assert(flushTraces);
      await flushTraces();
      const spans = exporter.getFinishedSpans();
      const timingKey = 'langfuse.observation.metadata.mentionTimingsMs';
      const timed = spans.filter(span => timingKey in span.attributes);
      assert(spans.some(span => span.name === 'discord.message.mention'));
      // Denied sends, lost acknowledgments, early exits and recall replies have no timing sample.
      const sent = analyticsEvents.filter(event => event.eventType === 'message_response');
      assert.equal(timed.length, delivery ? 0 : sent.length);
      if (!delivery) assert(sent.length >= 5);
      const required = [
        'admission',
        'replyMemberConfig',
        'admissionQuota',
        'sentiment',
        'quotaConfig',
        'memory',
        'promptHistory',
        'eventToReply'
      ];
      const timings = timed.map(span => {
        assert.equal(span.name, 'discord.message.mention');
        const values = JSON.parse(String(span.attributes[timingKey]));
        for (const key of required) assert(key in values, key);
        for (const [key, ms] of Object.entries(values)) {
          assert(required.includes(key) || key === 'discordVisibility' || key === 'url');
          assert(
            typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= values.eventToReply
          );
        }
        return values;
      });
      assert.equal(timings.filter(row => 'url' in row).length, delivery ? 0 : 1);
      if (!delivery) assert(timings.filter(row => 'discordVisibility' in row).length >= 2);
      if (editedHandoff) {
        assert(
          !JSON.stringify(
            spans.map(span => [span.name, span.attributes, span.events, span.status])
          ).includes(unrelatedMessage)
        );
        // Same requester, batched handoff, denied history, edited source, deleted source.
        assert.deepEqual(
          timings.slice(2, 7).map(row => 'discordVisibility' in row),
          [false, true, false, true, true]
        );
      }
    }
    process.stdout.write('offline-discord-regression-passed\n');
    assert.equal(unexpectedFetchCount, 0, 'a network request was attempted');
  }
  assert(!changingMembership, 'Startup continued after guild membership changed');
  for (const required of [
    'process-lock-mocked',
    'database-adapter-created',
    'postgres-client-mocked',
    'leader-lease-mocked',
    'database-connect-mocked',
    'policy-registry-mocked',
    'health-start-mocked',
    'client-login'
  ])
    assert(calls.includes(required), `missing startup step: ${required}`);
  if (legacyFailure) {
    assert.equal(commandWrites.length, 1);
    assert.equal(
      calls.filter(call => call === 'watch-recovery').length,
      1,
      'missing recovery watcher'
    );
    assert.equal(unexpectedFetchCount, 0);
  } else if (!regression) {
    for (const forbidden of [
      'cost-start-mocked',
      'guild-manager-client-mocked',
      'guild-sync-mocked',
      'scheduler-init-mocked',
      'scheduler-start-mocked',
      'guardrails-prewarm-mocked'
    ])
      assert(!calls.includes(forbidden), `passive startup unexpectedly ran: ${forbidden}`);
  }
  assert.equal(calls.includes('scheduler-init-mocked'), legacyFailure);
  assert.equal(calls.includes('scheduler-start-mocked'), legacyFailure);
  assert(!calls.includes('client-destroy'));
  process.stdout.write(JSON.stringify({ status: 'offline-startup-passed', steps: calls }) + '\n');
} finally {
  for (const interval of intervals) clearInterval(interval);
  globalThis.setInterval = nativeInterval;
  globalThis.fetch = nativeFetch;
  FixtureClient.latest?.destroy();
  process.chdir('/tmp');
  process.off('exit', cleanupDirectory);
  cleanupDirectory();
}
