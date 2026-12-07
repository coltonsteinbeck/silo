import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { Pool } from 'pg';
import { CommunityMemoryStore } from '../../database/community-memory';

const input = process.env.SILO_COMMUNITY_TEST_DATABASE_URL;

test.skipIf(!input)(
  'community memory limits capture and retention to opted-in guild sources',
  async () => {
    const url = new URL(input!);
    const loopback = Object.values(networkInterfaces())
      .flat()
      .some(
        address =>
          address?.internal && address.family === 'IPv4' && address.address === url.hostname
      );
    if (!loopback || !url.port || !/^\/silo_regression_[a-f0-9]{32}$/.test(url.pathname)) {
      throw new Error('Community memory integration requires a disposable test database');
    }
    const pool = new Pool({ connectionString: input, connectionTimeoutMillis: 3000 });
    const store = new CommunityMemoryStore(pool);
    const guildId = randomUUID();
    const channelId = 'eligible-channel';
    const authorId = 'consenting-author';
    const createdAt = new Date(Date.now() - 60_000);
    const source = {
      guildId,
      channelId,
      messageId: 'source',
      authorId,
      createdAt,
      revision: createdAt,
      body: 'apricot release notes'
    };
    try {
      expect(await store.capture(source, 'manual')).toBe(false);
      await store.setChannel(guildId, channelId, 'manual');
      expect(await store.capture(source, 'manual')).toBe(false);
      await store.setConsent(guildId, authorId, true);
      expect(await store.capture(source, 'manual')).toBe(false);
      await pool.query(
        "UPDATE app_private.community_memory_channels SET enabled_at = now() - interval '1 day' WHERE guild_id = $1",
        [guildId]
      );
      await pool.query(
        "UPDATE app_private.community_memory_consent SET consented_at = now() - interval '1 day' WHERE guild_id = $1",
        [guildId]
      );

      expect(await store.capture(source, 'automatic')).toBe(false);
      expect(await store.captureMode(source, authorId, false)).toBeNull();
      expect(await store.captureMode(source, authorId, true)).toBeNull();
      expect(await store.capture(source, 'manual')).toBe(true);
      expect(await store.captureMode(source, authorId, true)).toBe('manual');
      expect(await store.capture(source, 'manual')).toBe(false);
      expect((await store.searchSourceIds(guildId, channelId, 'apricot'))[0]?.message_id).toBe(
        source.messageId
      );
      expect(await store.searchSourceIds('another-guild', channelId, 'apricot')).toEqual([]);
      expect(await store.searchSourceIds(guildId, 'another-channel', 'apricot')).toEqual([]);

      await store.setChannel(guildId, channelId, 'automatic');
      expect(await store.captureMode(source, authorId, false)).toBe('automatic');
      const edit = {
        ...source,
        revision: new Date(createdAt.getTime() + 1000),
        body: 'pear release notes'
      };
      expect(await store.capture(edit, 'automatic')).toBe(true);
      expect(await store.capture(source, 'manual')).toBe(false);
      expect(await store.searchSourceIds(guildId, channelId, 'apricot')).toEqual([]);
      expect(await store.searchSourceIds(guildId, channelId, 'pear')).toHaveLength(1);

      await store.forgetSource(source);
      expect(await store.capture(edit, 'automatic')).toBe(false);
      expect(await store.searchSourceIds(guildId, channelId, 'pear')).toEqual([]);
      const second = { ...source, messageId: 'another-source' };
      expect(await store.capture(second, 'automatic')).toBe(true);
      await store.setConsent(guildId, authorId, false);
      expect(await store.capture(second, 'manual')).toBe(false);
      expect(await store.searchSourceIds(guildId, channelId, 'apricot')).toEqual([]);

      await pool.query(
        `INSERT INTO app_private.community_memory_sources
       (guild_id, channel_id, message_id, source_created_at, source_revision, expires_at)
       VALUES ($1, $2, 'expired', now() - interval '721 hours', now() - interval '721 hours',
         now() - interval '1 hour')`,
        [guildId, channelId]
      );
      expect(await store.purgeExpired('another-guild')).toBe(0);
      expect(await store.purgeExpired(guildId)).toBe(1);
      const privileges = await pool.query<{ exposed: boolean }>(`
      SELECT bool_or(has_table_privilege(role.oid, relation.oid, 'SELECT,INSERT,UPDATE,DELETE')
        OR has_any_column_privilege(role.oid, relation.oid, 'SELECT,INSERT,UPDATE')) AS exposed
      FROM pg_roles role CROSS JOIN pg_class relation
      JOIN pg_namespace ns ON ns.oid = relation.relnamespace
      WHERE role.rolname IN ('anon','authenticated','authenticator','service_role')
        AND ns.nspname = 'app_private'
        AND relation.relname IN ('community_memory_channels','community_memory_consent','community_memory_sources')
    `);
      expect(privileges.rows[0]?.exposed).toBe(false);
    } finally {
      await store.setChannel(guildId, channelId, 'off');
      await store.setConsent(guildId, authorId, false);
      await pool.end();
    }
  }
);
