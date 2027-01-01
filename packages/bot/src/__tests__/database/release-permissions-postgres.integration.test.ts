import { expect, mock, spyOn, test } from 'bun:test';
import { handleReactionFeedback } from '../../runtime/reaction-feedback';
import { FeedbackCommand } from '../../commands/feedback';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DiscordDeletionRecovery,
  openDeletionJournal
} from '../../runtime/discord-deletion-recovery';
import { networkInterfaces } from 'node:os';
import { Pool } from 'pg';
import { Client, GatewayIntentBits, Partials, SnowflakeUtil, type Guild } from 'discord.js';
import { guildManager } from '../../security/guild-manager';
import { deploymentDetector } from '../../security/deployment';
import { inactivityScheduler } from '../../security/inactivity-scheduler';
import { PostgresAdapter } from '../../database/postgres';
import { AdminAdapter } from '../../database/admin-adapter';
import { CommunityMemoryStore } from '../../database/community-memory';

const databaseUrl = process.env.SILO_RELEASE_DB_TEST_DATABASE_URL;

function openPool() {
  const target = new URL(databaseUrl!);
  const local = Object.values(networkInterfaces())
    .flat()
    .some(
      address =>
        address?.internal && address.family === 'IPv4' && address.address === target.hostname
    );
  if (!local || !target.port || !/^\/silo_regression_[a-f0-9]{32}$/.test(target.pathname)) {
    throw new Error('Release integration requires a disposable PostgreSQL database.');
  }
  return new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
}

test.skipIf(!databaseUrl)(
  'feedback replays count once per guild, message, actor and type',
  async () => {
    const pool = openPool();
    const first = new AdminAdapter(pool);
    const second = new AdminAdapter(pool);
    const receipt = {
      guildId: randomUUID(),
      channelId: 'fixture-channel',
      messageId: randomUUID(),
      userId: 'fixture-member',
      feedbackType: 'positive' as const
    };
    const otherGuild = randomUUID();
    const since = new Date(Date.now() - 60_000);
    try {
      await Promise.all([first.logFeedback(receipt), second.logFeedback(receipt)]);
      await second.logFeedback(receipt);
      await second.logFeedback({ ...receipt, feedbackType: 'negative' });
      await second.logFeedback({ ...receipt, guildId: otherGuild });
      expect(await first.getFeedbackStats(receipt.guildId, since)).toEqual({
        positive: 1,
        negative: 1
      });
      expect(await first.getFeedbackStats(otherGuild, since)).toEqual({ positive: 1 });
      expect(
        (
          await pool.query('SELECT 1 FROM response_feedback WHERE message_id = $1', [
            receipt.messageId
          ])
        ).rowCount
      ).toBe(3);
    } finally {
      await pool.query('DELETE FROM response_feedback WHERE message_id = $1', [receipt.messageId]);
      await pool.end();
    }
  }
);

test.skipIf(!databaseUrl)(
  'feedback upgrade retains the first receipt and independent votes',
  async () => {
    const migration = await Bun.file(
      new URL(
        '../../../../../supabase/migrations/20261207023000_deduplicate_response_feedback_receipts.sql',
        import.meta.url
      )
    ).text();
    const pool = openPool();
    const client = await pool.connect();
    const first = randomUUID();
    const replay = randomUUID();
    const noDate = randomUUID();
    const negative = randomUUID();
    const otherActor = randomUUID();
    const otherGuild = randomUUID();
    const guildId = randomUUID();
    const messageId = randomUUID();
    try {
      await client.query('BEGIN');
      await client.query('DROP INDEX public.response_feedback_receipt_unique');
      await client.query(
        `INSERT INTO response_feedback (id, guild_id, channel_id, message_id, user_id, feedback_type, created_at)
       VALUES ($3, $1, 'original-channel', $2, 'member', 'positive', '2026-11-01'),
              ($4, $1, 'test', $2, 'member', 'positive', '2026-12-01'),
              ($5, $1, 'test', $2, 'member', 'positive', NULL),
              ($6, $1, 'test', $2, 'member', 'negative', '2026-12-01'),
              ($7, $1, 'test', $2, 'other-member', 'positive', '2026-12-01'),
              ($8, 'other-fixture-guild', 'test', $2, 'member', 'positive', '2026-12-01')`,
        [guildId, messageId, first, replay, noDate, negative, otherActor, otherGuild]
      );
      await client.query(migration);
      await client.query(migration);
      const { rows } = await client.query(
        'SELECT id, channel_id FROM response_feedback WHERE message_id = $1',
        [messageId]
      );
      expect(rows).toHaveLength(4);
      expect(rows).toEqual(
        expect.arrayContaining([
          { id: first, channel_id: 'original-channel' },
          { id: negative, channel_id: 'test' },
          { id: otherActor, channel_id: 'test' },
          { id: otherGuild, channel_id: 'test' }
        ])
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  }
);

test.skipIf(!databaseUrl)(
  'a patch note can only claim and complete one delivery per version',
  async () => {
    const pool = openPool();
    const guildId = randomUUID();
    const authorId = 'fixture-author';
    const db = new AdminAdapter(pool);
    try {
      await db.configurePatchNotesWebhook(guildId, async () => ({
        guildId,
        createdBy: authorId,
        channelId: 'fixture-channel',
        webhookId: randomUUID(),
        encryptedToken: 'fixture-ciphertext'
      }));
      const claim = (adapter: AdminAdapter, hash = 'a'.repeat(64)) =>
        adapter.claimPatchNotesDelivery(guildId, '2.1.1', hash, authorId);
      expect((await Promise.all([claim(db), claim(db)])).filter(Boolean)).toHaveLength(1);
      const restarted = new AdminAdapter(pool);
      expect(await claim(restarted, 'b'.repeat(64))).toBe(false);
      await restarted.completePatchNotesDelivery(guildId, '2.1.1', 'fixture-message');
      expect(await claim(db)).toBe(false);
      await expect(
        db.completePatchNotesDelivery(guildId, '2.1.1', 'replacement-message')
      ).rejects.toThrow('Patch-note receipt could not be recorded.');
      const { rows } = await pool.query(
        'SELECT status, message_id FROM guild_patch_note_deliveries WHERE guild_id = $1',
        [guildId]
      );
      expect(rows).toEqual([{ status: 'delivered', message_id: 'fixture-message' }]);
    } finally {
      await pool.query('DELETE FROM guild_patch_note_deliveries WHERE guild_id = $1', [guildId]);
      await pool.query('DELETE FROM guild_patch_note_webhooks WHERE guild_id = $1', [guildId]);
      await pool.end();
    }
  }
);

test.skipIf(!databaseUrl)(
  'analytics containment revokes inherited API reads after view recreation',
  async () => {
    const migration = await Bun.file(
      new URL(
        '../../../../../supabase/migrations/20261126185051_restrict_operational_analytics_access.sql',
        import.meta.url
      )
    ).text();
    const pool = openPool();
    const client = await pool.connect();
    const apiCanRead = async () =>
      (
        await client.query<{ allowed: boolean }>(
          "SELECT has_table_privilege('silo_analytics_api_fixture', 'public.guild_metrics_daily', 'SELECT') AS allowed"
        )
      ).rows[0]?.allowed;
    try {
      await client.query(`
      BEGIN;
      CREATE ROLE silo_analytics_api_fixture NOLOGIN IN ROLE anon;
      CREATE ROLE silo_analytics_backend_fixture NOLOGIN;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anon;
      ALTER MATERIALIZED VIEW public.guild_metrics_daily RENAME TO silo_analytics_daily_original;
      CREATE MATERIALIZED VIEW public.guild_metrics_daily AS SELECT 'synthetic'::text AS marker;
      GRANT SELECT ON public.guild_metrics_daily TO silo_analytics_backend_fixture;
    `);
      expect(await apiCanRead()).toBe(true);
      await client.query(migration);
      expect(await apiCanRead()).toBe(false);
      await client.query('REFRESH MATERIALIZED VIEW public.guild_metrics_daily');
      await client.query('SET LOCAL ROLE silo_analytics_backend_fixture');
      expect((await client.query('SELECT marker FROM public.guild_metrics_daily')).rows).toEqual([
        { marker: 'synthetic' }
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  }
);

test.skipIf(!databaseUrl)(
  'hosted waitlist promotion is single-use and concurrent claimants respect capacity',
  async () => {
    const pool = openPool();
    const manager = new (guildManager.constructor as new () => typeof guildManager)();
    manager.init(pool, {} as Client);
    const guilds = Array.from({ length: 3 }, () => ({
      guildId: randomUUID(),
      guildName: 'test',
      ownerId: 'owner',
      memberCount: 2,
      warningChannelId: null
    }));
    const mode = deploymentDetector.getConfig();
    const config = spyOn(deploymentDetector, 'getConfig').mockReturnValue({
      ...mode,
      mode: 'hosted',
      isSelfHosted: false,
      isHosted: true,
      maxGuilds: (await manager.getActiveGuildCount()) + 1
    });
    try {
      for (const guild of guilds) {
        await pool.query(
          `INSERT INTO guild_waitlist(guild_id,guild_name,owner_id,status,expires_at)
        VALUES ($1,'test','owner','notified',NOW()+interval '48 hours')`,
          [guild.guildId]
        );
        expect(await manager.admitsGuild(guild.guildId)).toBe(false);
        expect(await manager.registerGuild(guild, 'hosted')).toBe(false);
      }
      const [a, b, expired] = guilds as [
        (typeof guilds)[number],
        (typeof guilds)[number],
        (typeof guilds)[number]
      ];
      await pool.query('UPDATE guild_waitlist SET expires_at = NOW() WHERE guild_id=$1', [
        expired.guildId
      ]);
      expect(await manager.registerGuild(expired, 'hosted', true)).toBe(false);
      const memory = new CommunityMemoryStore(pool);
      for (const guild of [a, b]) await memory.setConsent(guild.guildId, 'waiting-member', false);
      const results = await Promise.all([
        manager.registerGuild(a, 'hosted', true),
        manager.registerGuild(b, 'hosted', true)
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      const joined = results[0] ? a : b,
        waiting = results[0] ? b : a;
      expect(await manager.admitsGuild(joined.guildId)).toBe(true);
      expect(await manager.admitsGuild(waiting.guildId)).toBe(false);
      expect(await manager.registerGuild(joined, 'hosted', true)).toBe(false);
      expect(
        (await pool.query('SELECT status FROM guild_waitlist WHERE guild_id=$1', [waiting.guildId]))
          .rows[0].status
      ).toBe('notified');
      await memory.setChannel(joined.guildId, 'channel', 'automatic');
      const mode = await new CommunityMemoryStore(pool).captureMode(
        {
          guildId: joined.guildId,
          channelId: 'channel',
          messageId: 'sample',
          createdAt: new Date(Date.now() + 1000)
        },
        'waiting-member',
        false
      );
      expect(mode).toBeNull();
      await manager.handleGuildLeave(waiting.guildId);
      expect(
        (
          await pool.query(
            "SELECT guild_id FROM app_private.community_memory_consent WHERE guild_id=ANY($1::text[]) AND consented_at='infinity'",
            [[a.guildId, b.guildId]]
          )
        ).rows
      ).toEqual([{ guild_id: joined.guildId }]);
    } finally {
      config.mockRestore();
      const ids = guilds.map(g => g.guildId);
      await pool.query('DELETE FROM guild_registry WHERE guild_id=ANY($1::text[])', [ids]);
      await pool.query('DELETE FROM guild_waitlist WHERE guild_id=ANY($1::text[])', [ids]);
      await pool.end();
    }
  }
);

test.skipIf(!databaseUrl)(
  'a delayed join cannot put a promoted guild back on the waitlist',
  async () => {
    const pool = openPool();
    const manager = new (guildManager.constructor as new () => typeof guildManager)();
    manager.init(pool, {} as Client);
    const id = randomUUID();
    const guild = { id, name: 'test', ownerId: 'owner', memberCount: 2 } as Guild;
    const info = {
      guildId: id,
      guildName: guild.name,
      ownerId: guild.ownerId,
      memberCount: guild.memberCount,
      warningChannelId: null
    };
    const config = spyOn(deploymentDetector, 'getConfig').mockReturnValue({
      ...deploymentDetector.getConfig(),
      mode: 'hosted',
      isSelfHosted: false,
      isHosted: true,
      maxGuilds: (await manager.getActiveGuildCount()) + 1
    });
    const warningChannel = spyOn(manager, 'findWarningChannel').mockResolvedValue(null);
    const beforeEnqueue = Promise.withResolvers<void>();
    const allowEnqueue = Promise.withResolvers<void>();
    const addToWaitlist = manager.addToWaitlist.bind(manager);
    const enqueue = spyOn(manager, 'addToWaitlist').mockImplementation(async entry => {
      beforeEnqueue.resolve();
      await allowEnqueue.promise;
      return addToWaitlist(entry);
    });
    try {
      await pool.query(
        `INSERT INTO guild_waitlist (guild_id, guild_name, owner_id, status, expires_at)
       VALUES ($1, 'test', 'owner', 'notified', NOW() + INTERVAL '48 hours')`,
        [id]
      );
      const joining = manager.handleGuildJoin(guild);
      try {
        await Promise.race([beforeEnqueue.promise, joining]);
        expect(await manager.registerGuild(info, 'hosted', true)).toBe(true);
      } finally {
        allowEnqueue.resolve();
        await joining;
      }
      expect(await joining).toMatchObject({ success: true, action: 'joined' });
      expect(await manager.admitsGuild(id)).toBe(true);
      expect(
        (await pool.query('SELECT status FROM guild_waitlist WHERE guild_id = $1', [id])).rows
      ).toEqual([{ status: 'joined' }]);
    } finally {
      enqueue.mockRestore();
      warningChannel.mockRestore();
      config.mockRestore();
      await pool.query('DELETE FROM guild_registry WHERE guild_id = $1', [id]);
      await pool.query('DELETE FROM guild_waitlist WHERE guild_id = $1', [id]);
      await pool.end();
    }
  }
);

test.skipIf(!databaseUrl)(
  'only eligible commands can claim the last hosted reactivation slot',
  async () => {
    const pool = openPool();
    const manager = new (guildManager.constructor as new () => typeof guildManager)();
    manager.init(pool, {} as Client);
    const first = randomUUID();
    const second = randomUUID();
    const waitlisted = randomUUID();
    const manual = randomUUID();
    const unknown = randomUUID();
    const ids = [first, second, waitlisted, manual, unknown];
    const config = spyOn(deploymentDetector, 'getConfig').mockReturnValue({
      ...deploymentDetector.getConfig(),
      mode: 'hosted',
      isSelfHosted: false,
      isHosted: true,
      maxGuilds: (await manager.getActiveGuildCount()) + 1
    });
    const command = { reactivateInactive: true };
    try {
      await pool.query(
        `INSERT INTO guild_registry (guild_id, guild_name, owner_id, is_active, deactivation_reason, deactivated_at, scheduled_deletion_at)
       SELECT guild_id, 'test', 'owner', false,
              CASE WHEN guild_id = $2 THEN 'manual' ELSE 'inactivity' END,
              NOW(), NOW() + INTERVAL '30 days'
         FROM UNNEST($1::text[]) AS guild_id`,
        [[first, second, waitlisted, manual], manual]
      );
      await pool.query(
        `INSERT INTO guild_waitlist (guild_id, guild_name, owner_id) VALUES ($1, 'test', 'owner')`,
        [waitlisted]
      );
      expect(await manager.admitsGuild(first)).toBe(false);
      for (const id of [waitlisted, manual, unknown]) {
        expect(await manager.admitsGuild(id, command)).toBe(false);
      }
      const outcomes = await Promise.all([
        manager.admitsGuild(first, command),
        manager.admitsGuild(second, command)
      ]);
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      const winner = outcomes[0] ? first : second;
      const loser = outcomes[0] ? second : first;
      expect(await manager.admitsGuild(winner, command)).toBe(true);
      expect(await manager.admitsGuild(loser, command)).toBe(false);
      expect(await manager.admitsGuild(winner)).toBe(true);
      expect(
        (
          await pool.query(
            'SELECT is_active, deactivation_reason, deactivated_at, scheduled_deletion_at FROM guild_registry WHERE guild_id = $1',
            [winner]
          )
        ).rows
      ).toEqual([
        {
          is_active: true,
          deactivation_reason: null,
          deactivated_at: null,
          scheduled_deletion_at: null
        }
      ]);
      expect(
        (await pool.query('SELECT 1 FROM guild_registry WHERE guild_id = $1', [unknown])).rowCount
      ).toBe(0);
    } finally {
      config.mockRestore();
      await pool.query('DELETE FROM guild_registry WHERE guild_id = ANY($1::text[])', [ids]);
      await pool.query('DELETE FROM guild_waitlist WHERE guild_id = ANY($1::text[])', [ids]);
      await pool.end();
    }
  }
);

test.skipIf(!databaseUrl)(
  'scheduled deletion skips a guild reactivated after discovery and deletes a still-due guild',
  async () => {
    const pool = openPool();
    const manager = new (guildManager.constructor as new () => typeof guildManager)();
    manager.init(pool, {} as Client);
    const scheduler = new (
      inactivityScheduler.constructor as new () => typeof inactivityScheduler
    )();
    const recovered = randomUUID();
    const due = randomUUID();
    const ids = [recovered, due];
    const candidates = Promise.withResolvers<string[]>();
    const resume = Promise.withResolvers<void>();
    scheduler.init(
      {
        connect: () => pool.connect(),
        query: async (sql: string, params: unknown[]) => {
          const result = await pool.query(sql, params);
          if (sql.includes('get_guilds_for_data_deletion()')) {
            candidates.resolve(result.rows.map(row => row.guild_id));
            await resume.promise;
          }
          return result;
        }
      } as unknown as Pool,
      {} as Client
    );
    const config = spyOn(deploymentDetector, 'getConfig').mockReturnValue({
      ...deploymentDetector.getConfig(),
      mode: 'hosted',
      isSelfHosted: false,
      isHosted: true,
      maxGuilds: (await manager.getActiveGuildCount()) + 1
    });
    try {
      await pool.query(
        `INSERT INTO guild_registry (guild_id, guild_name, owner_id, is_active, deactivation_reason, deactivated_at, scheduled_deletion_at)
         SELECT guild_id, 'test', 'owner', false, 'inactivity',
                NOW() - INTERVAL '31 days', NOW() - INTERVAL '1 day'
           FROM UNNEST($1::text[]) AS guild_id`,
        [ids]
      );
      await pool.query(
        `INSERT INTO analytics_events (guild_id, user_id, event_type)
         SELECT guild_id, 'test', 'message_response' FROM UNNEST($1::text[]) AS guild_id`,
        [ids]
      );
      await pool.query(
        "INSERT INTO app_private.community_memory_channels(guild_id,channel_id,automatic) SELECT unnest($1::text[]),'test',true",
        [ids]
      );
      await pool.query(
        "INSERT INTO app_private.community_memory_consent(guild_id,author_id) SELECT unnest($1::text[]),'author'",
        [ids]
      );
      await pool.query(
        `INSERT INTO app_private.community_memory_sources
         (guild_id,channel_id,message_id,author_id,body,source_created_at,source_revision,expires_at)
         SELECT unnest($1::text[]),'test','message','author','sample',now(),now(),now()+interval '720 hours'`,
        [ids]
      );
      const deletion = scheduler.processDataDeletions();
      try {
        const selected = await Promise.race([candidates.promise, deletion.then(() => [])]);
        expect(selected).toEqual(expect.arrayContaining(ids));
        expect(await manager.admitsGuild(recovered, { reactivateInactive: true })).toBe(true);
      } finally {
        resume.resolve();
        await deletion;
      }
      for (const table of [
        'community_memory_channels',
        'community_memory_consent',
        'community_memory_sources'
      ]) {
        expect(
          (
            await pool.query(
              `SELECT guild_id FROM app_private.${table} WHERE guild_id = ANY($1::text[])`,
              [ids]
            )
          ).rows
        ).toEqual([{ guild_id: recovered }]);
      }
      const memory = new CommunityMemoryStore(pool);
      await memory.setConsent(due, 'former-member', false);
      expect(
        (
          await pool.query('SELECT 1 FROM app_private.community_memory_consent WHERE guild_id=$1', [
            due
          ])
        ).rowCount
      ).toBe(0);
      expect(await deletion).toEqual({ deleted: 1, failed: 0 });
      expect(await manager.admitsGuild(recovered)).toBe(true);
      expect(
        (
          await pool.query(
            'SELECT guild_id FROM analytics_events WHERE guild_id = ANY($1::text[])',
            [ids]
          )
        ).rows
      ).toEqual([{ guild_id: recovered }]);
      expect(
        (await pool.query('SELECT 1 FROM guild_registry WHERE guild_id = $1', [due])).rowCount
      ).toBe(0);
    } finally {
      config.mockRestore();
      await pool.query('DELETE FROM analytics_events WHERE guild_id = ANY($1::text[])', [ids]);
      await pool.query('DELETE FROM guild_registry WHERE guild_id = ANY($1::text[])', [ids]);
      await pool.end();
    }
  }
);

test.skipIf(!databaseUrl)(
  'conversation deletion wins across sessions in either write order',
  async () => {
    const pool = openPool();
    const writer = new PostgresAdapter(databaseUrl!);
    const remover = new PostgresAdapter(databaseUrl!);
    const guild = randomUUID(),
      channel = randomUUID();
    const turn = (source: string, guildId = guild, sourceCreatedAt = new Date()) => {
      const scope = { guildId, channelId: channel, promptHash: 'fixture' };
      return {
        turnId: randomUUID(),
        sourceCreatedAt,
        requesterUserId: 'requester',
        promptEligible: true,
        safetyState: 'allowed',
        safetyCategories: [],
        userMessage: {
          ...scope,
          role: 'user' as const,
          discordMessageId: source,
          userId: 'requester',
          content: 'fixture'
        },
        assistantMessage: {
          ...scope,
          role: 'assistant' as const,
          discordMessageId: randomUUID(),
          replyToMessageId: source,
          userId: 'bot',
          content: 'reply'
        }
      };
    };
    const read = async (id: string) =>
      (await pool.query('SELECT id FROM conversation_messages WHERE turn_id=$1', [id])).rowCount;
    try {
      const early = turn(randomUUID());
      await remover.forgetConversationMessages(guild, channel, [
        early.userMessage.discordMessageId,
        early.userMessage.discordMessageId
      ]);
      expect(await writer.storeConversationTurn(early)).toEqual([]);
      expect(await read(early.turnId)).toBe(0);
      const delivered = turn(randomUUID());
      await writer.storeConversationTurn(delivered);
      expect(await read(delivered.turnId)).toBe(2);
      await remover.forgetConversationMessages(guild, channel, [
        delivered.assistantMessage.discordMessageId
      ]);
      expect(await read(delivered.turnId)).toBe(0);
      expect(await writer.storeConversationTurn(delivered)).toEqual([]);
      const original = turn(randomUUID()),
        reply = turn(randomUUID());
      Object.assign(reply.userMessage, {
        replyToMessageId: original.userMessage.discordMessageId,
        referencedContent: 'copied fixture'
      });
      await writer.storeConversationTurn(original);
      await writer.storeConversationTurn(reply);
      const unrelated = turn(randomUUID());
      await writer.storeConversationTurn(unrelated);
      const scope = {
        guildId: guild,
        channelId: channel,
        promptHash: 'fixture',
        requesterUserId: 'requester'
      };
      expect(
        (await writer.getPromptContext(scope)).messages.some(row => row.turnId === original.turnId)
      ).toBe(true);
      await remover.stageDiscordMessageDeletions(guild, channel, [
        original.userMessage.discordMessageId
      ]);
      for (const selection of [
        scope,
        { ...scope, replyToMessageId: original.assistantMessage.discordMessageId },
        { ...scope, replyToMessageId: reply.assistantMessage.discordMessageId }
      ]) {
        const { messages } = await writer.getPromptContext(selection);
        expect(messages.some(row => row.turnId === original.turnId)).toBe(false);
        expect(messages.some(row => row.referencedContent === 'copied fixture')).toBe(false);
      }
      expect(
        (await writer.getPromptContext(scope)).messages.some(row => row.turnId === unrelated.turnId)
      ).toBe(true);
      await remover.forgetConversationMessages(guild, channel, [
        original.userMessage.discordMessageId
      ]);
      expect(
        (
          await pool.query(
            "SELECT referenced_content FROM conversation_messages WHERE turn_id=$1 AND role='user'",
            [reply.turnId]
          )
        ).rows
      ).toEqual([{ referenced_content: null }]);
      expect(await writer.storeConversationTurn({ ...reply, turnId: randomUUID() })).toEqual([]);
      await new CommunityMemoryStore(pool).forgetSource({
        guildId: guild,
        channelId: channel,
        messageId: original.userMessage.discordMessageId,
        createdAt: new Date()
      });
      const legacy = turn(SnowflakeUtil.generate().toString()).userMessage;
      expect((await writer.storeConversationMessage(legacy)).discordMessageId).toBe(
        legacy.discordMessageId
      );
      const blocked = {
        ...turn(randomUUID()),
        promptEligible: false,
        safetyState: 'input_blocked'
      };
      await writer.storeConversationTurn(blocked);
      const history = await writer.getPromptContext(scope);
      expect(history.exclusionReasons).toMatchObject({ legacy: 1, unsafe_or_ineligible: 1 });
      expect(history.messages.map(row => row.turnId).sort()).toEqual(
        [reply.turnId, reply.turnId, unrelated.turnId, unrelated.turnId].sort()
      );
      for (const replyToMessageId of [
        legacy.discordMessageId,
        blocked.assistantMessage.discordMessageId
      ]) {
        expect((await writer.getPromptContext({ ...scope, replyToMessageId })).messages).toEqual(
          []
        );
      }
      const replyToMessageId = unrelated.assistantMessage.discordMessageId;
      const direct = await writer.getPromptContext({ ...scope, replyToMessageId });
      expect(direct.messages.map(row => row.role)).toEqual(['user', 'assistant']);
      for (const otherScope of [
        { guildId: randomUUID() },
        { channelId: randomUUID() },
        { promptHash: 'other' }
      ]) {
        expect(
          (await writer.getPromptContext({ ...scope, ...otherScope, replyToMessageId })).messages
        ).toEqual([]);
      }
      await remover.forgetConversationMessages(guild, channel, [legacy.discordMessageId]);
      await expect(writer.storeConversationMessage(legacy)).rejects.toThrow(
        'source expired or deleted'
      );
      const overlap = turn(randomUUID());
      const pendingDelete = await pool.connect();
      let pendingWrite: ReturnType<PostgresAdapter['storeConversationTurn']> | undefined;
      try {
        await pendingDelete.query('BEGIN');
        await pendingDelete.query(
          'SELECT app_private.forget_conversation_messages($1,$2,$3::text[])',
          [guild, channel, [overlap.userMessage.discordMessageId]]
        );
        pendingWrite = writer.storeConversationTurn(overlap);
        const deadline = Date.now() + 2000;
        let waiting = false;
        while (!waiting && Date.now() < deadline) {
          waiting = (
            await pendingDelete.query(
              'SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting'
            )
          ).rows[0].waiting;
          if (!waiting) await Bun.sleep(10);
        }
        expect(waiting).toBe(true);
        await pendingDelete.query('COMMIT');
        expect(await pendingWrite).toEqual([]);
      } finally {
        await pendingDelete.query('ROLLBACK');
        pendingDelete.release();
        await pendingWrite;
      }
      expect(await read(overlap.turnId)).toBe(0);
      expect(
        await writer.storeConversationTurn(turn(early.userMessage.discordMessageId, randomUUID()))
      ).toHaveLength(2);
      await pool.query(
        "UPDATE app_private.conversation_message_deletions SET deleted_at=now()-interval '2 days' WHERE guild_id=$1",
        [guild]
      );
      await remover.cleanupAssistantMessageIngress(randomUUID());
      expect(
        (
          await pool.query(
            'SELECT 1 FROM app_private.conversation_message_deletions WHERE guild_id=$1',
            [guild]
          )
        ).rowCount
      ).toBeGreaterThan(0);
      await remover.cleanupAssistantMessageIngress(guild);
      expect(
        (
          await pool.query(
            'SELECT 1 FROM app_private.conversation_message_deletions WHERE guild_id=$1',
            [guild]
          )
        ).rowCount
      ).toBe(0);
      expect(
        await writer.storeConversationTurn(
          turn(early.userMessage.discordMessageId, guild, new Date(Date.now() - 2 * 86400000))
        )
      ).toEqual([]);
    } finally {
      await pool.query('DELETE FROM conversation_messages WHERE channel_id=$1', [channel]);
      await Promise.all([writer.disconnect(), remover.disconnect(), pool.end()]);
    }
  }
);

test.skipIf(!databaseUrl)(
  'persists only incomplete deletion work within a guild after restart',
  async () => {
    const pool = openPool();
    const remover = new PostgresAdapter(databaseUrl!);
    const restarted = new PostgresAdapter(databaseUrl!);
    const community = new CommunityMemoryStore(pool);
    const guild = randomUUID();
    const otherGuild = randomUUID();
    const channel = randomUUID();
    const first = SnowflakeUtil.generate().toString();
    const second = SnowflakeUtil.generate().toString();
    const source = (messageId: string) => ({
      guildId: guild,
      channelId: channel,
      messageId,
      createdAt: new Date(SnowflakeUtil.timestampFrom(messageId))
    });
    try {
      await community.setChannel(guild, channel, 'automatic');
      await community.setConsent(guild, 'fixture-author', true);
      await pool.query(
        `INSERT INTO app_private.community_memory_sources
         (guild_id, channel_id, message_id, author_id, body, source_created_at, source_revision, expires_at)
       SELECT $1, $2, id, 'fixture-author', 'fixture content', now(), now(), now() + INTERVAL '720 hours'
       FROM unnest($3::text[]) AS ids(id)`,
        [guild, channel, [first, second]]
      );
      expect(
        new Set(await remover.stageDiscordMessageDeletions(guild, channel, [first, second, first]))
      ).toEqual(new Set([first, second]));
      expect(await remover.stageDiscordMessageDeletions(guild, channel, [first, second])).toEqual(
        []
      );
      await remover.stageDiscordMessageDeletions(otherGuild, channel, [first]);
      await remover.forgetConversationMessages(guild, channel, [first]);
      await community.forgetSource(source(second));

      await pool.query(
        "UPDATE app_private.conversation_message_deletions SET deleted_at=now()-interval '2 days' WHERE guild_id=$1",
        [guild]
      );
      await remover.cleanupAssistantMessageIngress(guild);
      await remover.forgetConversationMessages(guild, channel, [randomUUID()]);
      const pending = await restarted.listPendingDiscordMessageDeletions(guild);
      expect(
        pending.map(row => [row.message_id, row.conversation_pending, row.community_pending])
      ).toEqual([
        [first, false, true],
        [second, true, false]
      ]);
      expect(await restarted.listPendingDiscordMessageDeletions(guild, pending[0])).toEqual(
        pending.slice(1)
      );
      expect(await restarted.stageDiscordMessageDeletions(guild, channel, [first, second])).toEqual(
        []
      );
      await restarted.forgetConversationMessages(guild, channel, [second]);
      await community.forgetSource(source(first));
      expect(await restarted.listPendingDiscordMessageDeletions(guild)).toEqual([]);
      expect(await restarted.listPendingDiscordMessageDeletions(otherGuild)).toHaveLength(1);
      expect(
        (
          await pool.query(
            'SELECT body FROM app_private.community_memory_sources WHERE guild_id = $1',
            [guild]
          )
        ).rows
      ).toEqual([{ body: null }, { body: null }]);
    } finally {
      await pool.query('DELETE FROM app_private.community_memory_channels WHERE guild_id = $1', [
        guild
      ]);
      await pool.query('DELETE FROM app_private.community_memory_consent WHERE guild_id = $1', [
        guild
      ]);
      await pool.query(
        'DELETE FROM app_private.conversation_message_deletions WHERE guild_id = ANY ($1::text[])',
        [[guild, otherGuild]]
      );
      await Promise.all([remover.disconnect(), restarted.disconnect(), pool.end()]);
    }
  }
);

test.skipIf(!databaseUrl)(
  'documented permanent memory uninstall permits a later guild purge',
  async () => {
    const instructions = await Bun.file(
      new URL('../../../../../docs/DISCORD_FEATURES.md', import.meta.url)
    ).text();
    const sql = instructions
      .split('For a permanent uninstall,')[1]
      ?.match(/```sql\n([\s\S]*?)\n```/)?.[1];
    expect(sql).toBeDefined();
    const pool = openPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const id = randomUUID();
      await client.query(
        "INSERT INTO guild_registry (guild_id,guild_name,owner_id) VALUES ($1,'fixture','owner')",
        [id]
      );
      await client.query(sql!);
      expect(
        (await client.query('DELETE FROM guild_registry WHERE guild_id=$1', [id])).rowCount
      ).toBe(1);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  }
);

test.skipIf(!databaseUrl)(
  'replays a deletion after PostgreSQL loss and abrupt process death',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'silo-deletion-crash-'));
    const guild = randomUUID(),
      channel = randomUUID(),
      message = SnowflakeUtil.generate().toString();
    const pool = openPool();
    const adapter = new PostgresAdapter(databaseUrl!);
    const dbId = await new AdminAdapter(pool).getVoiceQuotaDatabaseId();
    const community = new CommunityMemoryStore(pool);
    const source = new URL('../../runtime/discord-deletion-recovery.ts', import.meta.url).href;
    const recovery = new DiscordDeletionRecovery(
      adapter,
      community,
      id => id === guild,
      async () => true,
      error => {
        throw error;
      },
      openDeletionJournal('fixture', dbId, directory)
    );
    try {
      await community.setChannel(guild, channel, 'automatic');
      await community.setConsent(guild, 'fixture-author', true);
      await pool.query(
        `INSERT INTO app_private.community_memory_sources
      (guild_id,channel_id,message_id,author_id,body,source_created_at,source_revision,expires_at)
      VALUES ($1,$2,$3,'fixture-author','stored fixture',now(),now(),now()+interval '30 days')`,
        [guild, channel, message]
      );
      const child = Bun.spawnSync(
        [
          process.execPath,
          '--no-env-file',
          '-e',
          `
      import { DiscordDeletionRecovery, openDeletionJournal } from ${JSON.stringify(source)};
      import { Pool } from 'pg';
      const [dir, db, guild, channel, id] = process.argv.slice(1);
      const offline = new Pool({host:dir, connectionTimeoutMillis:1000});
      let unavailable = false;
      const worker = new DiscordDeletionRecovery({}, {}, () => true,
        async () => { await offline.query('SELECT 1'); return true; },
        error => { unavailable = error.code === 'ENOENT'; }, openDeletionJournal('fixture', db, dir));
      await worker.deleteMessages(guild, channel, [id]);
      if (!unavailable) process.exit(1);
      process.kill(process.pid, 'SIGKILL');
    `,
          directory,
          dbId,
          guild,
          channel,
          message
        ],
        {
          cwd: new URL('../../../', import.meta.url).pathname,
          env: { PATH: process.env.PATH },
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 10000
        }
      );
      expect(child.signalCode, child.stderr.toString()).toBe('SIGKILL');
      await recovery.reconcile(guild);
      expect(
        (
          await pool.query(
            'SELECT body FROM app_private.community_memory_sources WHERE guild_id=$1',
            [guild]
          )
        ).rows
      ).toEqual([{ body: null }]);
      expect(
        (
          await pool.query(
            'SELECT conversation_pending, community_pending FROM app_private.conversation_message_deletions WHERE guild_id=$1',
            [guild]
          )
        ).rows
      ).toEqual([{ conversation_pending: false, community_pending: false }]);
      const journal = openDeletionJournal('fixture', dbId, directory);
      try {
        expect(journal.query('SELECT * FROM pending').all()).toEqual([]);
      } finally {
        journal.close();
      }
    } finally {
      recovery.stop();
      await community.setChannel(guild, channel, 'off');
      await pool.query('DELETE FROM app_private.community_memory_consent WHERE guild_id=$1', [
        guild
      ]);
      await pool.query('DELETE FROM app_private.conversation_message_deletions WHERE guild_id=$1', [
        guild
      ]);
      await Promise.all([pool.end(), adapter.disconnect()]);
      rmSync(directory, { recursive: true, force: true });
    }
  }
);

test.skipIf(!databaseUrl)(
  'feedback handlers persist once, acknowledge after commit and ignore non-Silo authors',
  async () => {
    const pool = openPool();
    const adminDb = new AdminAdapter(pool);
    const guildId = randomUUID();
    const messageId = randomUUID();
    const member = { id: 'fixture-member', bot: false };
    const log = {
      error: mock(() => {}),
      warn: mock(() => {}),
      info: mock(() => {}),
      debug: mock(() => {})
    };
    const message = {
      id: messageId,
      channelId: 'fixture-channel',
      guildId,
      author: { id: 'silo' },
      deletable: false
    };
    try {
      const editReply = mock(async () => {
        const result = await pool.query(
          'SELECT count(*)::int AS count FROM user_feedback WHERE guild_id=$1',
          [guildId]
        );
        expect(result.rows[0].count).toBe(1);
      });
      await new FeedbackCommand(adminDb).handleModalSubmit({
        id: 'fixture-interaction-' + guildId,
        customId: 'feedback_modal_bug',
        guildId,
        user: { id: member.id, username: 'fixture' },
        fields: { getTextInputValue: () => 'Synthetic feedback' },
        deferReply: mock(async () => {}),
        editReply
      });
      expect(editReply).toHaveBeenCalledTimes(1);
      await Promise.all([
        adminDb.submitFeedback({
          interactionId: 'fixture-interaction-' + guildId,
          guildId,
          userId: member.id,
          username: 'fixture',
          feedbackType: 'bug',
          content: 'Synthetic feedback',
          context: 'Synthetic feedback'
        }),
        adminDb.submitFeedback({
          interactionId: 'fixture-interaction-' + guildId,
          guildId,
          userId: member.id,
          username: 'fixture',
          feedbackType: 'bug',
          content: 'Synthetic feedback',
          context: 'Synthetic feedback'
        })
      ]);
      expect(
        (
          await pool.query('SELECT count(*)::int AS count FROM user_feedback WHERE guild_id=$1', [
            guildId
          ])
        ).rows[0].count
      ).toBe(1);
      for (const partial of [true, false, false]) {
        const reaction = { partial, fetch: mock(async () => {}), message, emoji: { name: '👍' } };
        await handleReactionFeedback({
          reaction: reaction as never,
          user: member as never,
          client: { user: { id: 'silo' } } as never,
          adminDb,
          permissions: {} as never,
          log
        });
      }
      await handleReactionFeedback({
        reaction: {
          partial: false,
          message: { ...message, id: randomUUID(), author: { id: 'other' } },
          emoji: { name: '👍' }
        } as never,
        user: member as never,
        client: { user: { id: 'silo' } } as never,
        adminDb,
        permissions: {} as never,
        log
      });
      await handleReactionFeedback({
        reaction: { partial: false, message, emoji: { name: '👍' } } as never,
        user: { ...member, bot: true } as never,
        client: { user: { id: 'silo' } } as never,
        adminDb,
        permissions: {} as never,
        log
      });
      const result = await pool.query(
        'SELECT count(*)::int AS count FROM response_feedback WHERE guild_id=$1',
        [guildId]
      );
      expect(result.rows[0].count).toBe(1);
      expect(log.error).not.toHaveBeenCalled();
    } finally {
      await pool.query('DELETE FROM user_feedback WHERE guild_id=$1', [guildId]);
      await pool.query('DELETE FROM response_feedback WHERE guild_id=$1', [guildId]);
      await pool.end();
    }
  }
);

test.skipIf(!databaseUrl)(
  'Discord reaction events for cold and warm messages reach durable feedback once',
  async () => {
    const pool = openPool();
    const adminDb = new AdminAdapter(pool);
    const guildId = randomUUID();
    const log = {
      error: mock(() => {}),
      warn: mock(() => {}),
      info: mock(() => {}),
      debug: mock(() => {})
    };
    const client = new Client({
      intents: [GatewayIntentBits.GuildMessageReactions],
      partials: [Partials.Message, Partials.Reaction]
    });
    Object.defineProperty(client, 'user', { value: { id: 'silo' } });
    const action = (client as unknown as { actions: { MessageReactionAdd: any } }).actions
      .MessageReactionAdd;
    const member = { id: 'member', bot: false };
    action.getUserFromMember = () => member;
    action.getChannel = () => ({ isTextBased: () => true });
    const tasks: Promise<void>[] = [];
    client.on('messageReactionAdd', (reaction, user) => {
      tasks.push(
        handleReactionFeedback({ reaction, user, client, adminDb, permissions: {} as never, log })
      );
    });
    try {
      for (const partial of [true, false]) {
        const messageId = randomUUID();
        const message = {
          id: messageId,
          guildId,
          channelId: 'fixture-channel',
          author: { id: 'silo' },
          deletable: false,
          partial
        };
        const reaction = {
          partial,
          message,
          emoji: { name: '👍' },
          fetch: mock(async () => {}),
          _add: mock(() => {})
        };
        action.getMessage = () => ({ ...message, reactions: { _add: () => reaction } });
        for (let replay = 0; replay < 2; replay++)
          action.handle({
            emoji: { name: '👍' },
            user_id: member.id,
            guild_id: guildId,
            channel_id: 'fixture-channel',
            message_id: messageId
          });
        await Promise.all(tasks.splice(0));
        const result = await pool.query(
          'SELECT count(*)::int AS count FROM response_feedback WHERE guild_id=$1 AND message_id=$2',
          [guildId, messageId]
        );
        expect(result.rows[0].count).toBe(1);
      }
      expect(log.error).not.toHaveBeenCalled();
    } finally {
      await pool.query('DELETE FROM response_feedback WHERE guild_id=$1', [guildId]);
      await pool.end();
      client.destroy();
    }
  }
);

test.skipIf(!databaseUrl)(
  'config persists across pool restart and isolates other guilds and members',
  async () => {
    const { ConfigCommand } = await import('../../commands/config');
    const { PermissionManager } = await import('../../permissions/manager');
    const { GuildMember, MessageFlags, PermissionsBitField, PermissionFlagsBits } =
      await import('discord.js');
    const guildId = randomUUID();
    const other = randomUUID();
    const admin = randomUUID();
    const memberId = randomUUID();
    const confirmations = {
      retention: '✅ Memory retention set to **14** days',
      'rate-limit': '✅ Rate limit multiplier set to **2x**',
      'alerts-channel': '✅ Alerts channel set to <#alerts>'
    };
    const change = async (
      actor: string,
      enabled: boolean,
      setting?: keyof typeof confirmations
    ) => {
      const pool = openPool();
      try {
        const db = new AdminAdapter(pool);
        const member = Object.create(GuildMember.prototype);
        Object.defineProperty(member, 'permissions', {
          value: new PermissionsBitField(actor === admin ? PermissionFlagsBits.Administrator : 0n)
        });
        const deferReply = mock(async () => {});
        const editReply = mock(async () => {});
        await new ConfigCommand(db, new PermissionManager(db)).execute({
          user: { id: actor },
          guildId,
          member,
          options: {
            getSubcommand: () => setting ?? 'auto-thread',
            getBoolean: () => enabled,
            getInteger: () => (enabled ? 14 : 7),
            getNumber: () => (enabled ? 2 : 1),
            getChannel: () => ({ id: enabled ? 'alerts' : 'denied' })
          },
          deferReply,
          editReply
        } as unknown as import('discord.js').ChatInputCommandInteraction);
        expect(deferReply).toHaveBeenCalledTimes(1);
        expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(editReply).toHaveBeenCalledTimes(1);
        expect(editReply).toHaveBeenCalledWith({
          content:
            actor !== admin
              ? 'You need admin permissions to use this command.'
              : setting
                ? confirmations[setting]
                : `✅ Automatic threads ${enabled ? 'enabled' : 'disabled'}`
        });
      } finally {
        await pool.end();
      }
    };
    const reader = openPool();
    try {
      const db = new AdminAdapter(reader);
      const otherConfig = await db.setServerConfig({
        guildId: other,
        autoThread: false,
        memoryRetentionDays: 17
      });
      const expectSettings = async (enabled: boolean) => {
        expect((await db.getServerConfig(guildId))?.autoThread).toBe(enabled);
        expect(await db.getServerConfig(other)).toEqual(otherConfig);
      };
      await change(admin, true);
      await expectSettings(true);
      await change(memberId, false);
      await expectSettings(true);
      await change(admin, false);
      await expectSettings(false);
      await reader.query(
        "INSERT INTO guild_registry (guild_id, guild_name, owner_id) VALUES ($1, 'fixture', $2)",
        [guildId, admin]
      );
      for (const setting of ['retention', 'rate-limit', 'alerts-channel'] as const) {
        await change(admin, true, setting);
        await change(memberId, false, setting);
      }
      const saved = await db.getServerConfig(guildId);
      expect(saved?.memoryRetentionDays).toBe(14);
      expect(Number(saved?.rateLimitMultiplier)).toBe(2);
      expect(await db.getAlertsChannel(guildId)).toBe('alerts');
      await expectSettings(false);
      const events = await reader.query(
        "SELECT user_id FROM audit_logs WHERE guild_id=$1 AND action='config_changed'",
        [guildId]
      );
      expect(events.rows).toEqual(Array(5).fill({ user_id: admin }));
    } finally {
      try {
        await reader.query('DELETE FROM guild_registry WHERE guild_id=$1', [guildId]);
        await reader.query('DELETE FROM audit_logs WHERE guild_id IN ($1, $2)', [guildId, other]);
        await reader.query('DELETE FROM server_config WHERE guild_id IN ($1, $2)', [
          guildId,
          other
        ]);
      } finally {
        await reader.end();
      }
    }
  }
);
