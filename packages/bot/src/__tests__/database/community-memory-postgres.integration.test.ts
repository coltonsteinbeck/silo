import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { Pool } from 'pg';
import { CommunityMemoryStore } from '../../database/community-memory';

const input = process.env.SILO_COMMUNITY_TEST_DATABASE_URL;

test.skipIf(!input)(
  'community memory defaults eligible sources on and durably honors member opt-out',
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
    const authorId = 'member-without-preference';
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
      await pool.query(
        "UPDATE app_private.community_memory_channels SET enabled_at = now() - interval '1 day' WHERE guild_id = $1",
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
      expect(
        await store.captureMode({ ...source, messageId: 'unsaved-edit' }, authorId, true)
      ).toBeNull();
      expect(await store.captureMode(source, authorId, true)).toBe('manual');
      const edit = {
        ...source,
        revision: new Date(createdAt.getTime() + 1000),
        body: 'pear release notes'
      };
      expect(await store.capture(edit, 'automatic')).toBe(true);
      expect(await store.capture(source, 'manual')).toBe(false);
      expect(await store.searchSourceIds(guildId, channelId, 'apricot')).toEqual([]);
      expect(await store.searchSourceIds(guildId, channelId, 'pear')).toHaveLength(1);

      // Late edits cannot erase a newer revision. Redaction can recover, deletion is final.
      await store.clearRevision(source, source.revision);
      expect(await store.searchSourceIds(guildId, channelId, 'pear')).toHaveLength(1);
      await store.clearRevision(source, edit.revision);
      expect(await store.searchSourceIds(guildId, channelId, 'pear')).toEqual([]);
      expect(await store.capture(edit, 'manual')).toBe(false);
      expect(await store.captureMode(source, authorId, true)).toBe('manual');
      expect(
        await store.capture({ ...edit, revision: new Date(+edit.revision + 1) }, 'manual')
      ).toBe(true);
      // Startup may encounter the new schema before the migration ledger contains its filename.
      const replay = readFileSync(
        new URL(
          '../../../../../supabase/migrations/20261207000000_community_memory_revision_redaction.sql',
          import.meta.url
        ),
        'utf8'
      );
      await pool.query(replay);
      expect(await store.searchSourceIds(guildId, channelId, 'pear')).toHaveLength(1);
      await expect(
        pool.query(
          'UPDATE app_private.community_memory_sources SET author_id=NULL WHERE guild_id=$1 AND message_id=$2',
          [guildId, source.messageId]
        )
      ).rejects.toMatchObject({ code: '23514' });
      await store.forgetSource(source);
      expect(await store.capture(edit, 'automatic')).toBe(false);
      expect(await store.searchSourceIds(guildId, channelId, 'pear')).toEqual([]);
      const second = { ...source, messageId: 'another-source' };
      expect(await store.capture(second, 'automatic')).toBe(true);
      await store.setConsent(guildId, authorId, false);
      expect(await store.capture(second, 'manual')).toBe(false);
      expect(await store.searchSourceIds(guildId, channelId, 'apricot')).toEqual([]);

      const restarted = new CommunityMemoryStore(pool);
      expect(await restarted.captureMode(second, authorId, false)).toBeNull();
      expect(await restarted.capture(second, 'automatic')).toBe(false);
      const priorOptOut = { ...source, authorId: 'opted-out-before-first-message' };
      await store.setConsent(guildId, priorOptOut.authorId, false);
      expect(await restarted.captureMode(priorOptOut, priorOptOut.authorId, false)).toBeNull();
      expect(
        await restarted.capture({ ...priorOptOut, messageId: 'blocked-source' }, 'manual')
      ).toBe(false);
      await restarted.setConsent(guildId, authorId, true);
      expect(await restarted.capture({ ...second, messageId: 'backfill' }, 'automatic')).toBe(
        false
      );
      const freshAt = new Date(Date.now() - 1000);
      await pool.query(
        "UPDATE app_private.community_memory_consent SET consented_at = now() - interval '2 seconds' WHERE guild_id = $1 AND author_id = $2",
        [guildId, authorId]
      );
      const fresh = { ...source, messageId: 'fresh', createdAt: freshAt, revision: freshAt };
      const race = { ...fresh, authorId: 'racing-author', messageId: 'concurrent' };
      expect(await restarted.capture(fresh, 'automatic')).toBe(true);
      await Promise.all([
        store.capture(race, 'automatic'),
        restarted.setConsent(guildId, race.authorId, false)
      ]);
      expect(await store.capture(race, 'automatic')).toBe(false);
      expect(await store.searchSourceIds(guildId, channelId, 'apricot')).toHaveLength(1);

      await pool.query(
        `INSERT INTO app_private.community_memory_sources
       (guild_id, channel_id, message_id, source_created_at, source_revision, expires_at)
       SELECT $1, $2, 'expired-' || n, now() - interval '721 hours', now() - interval '721 hours',
         now() - interval '1 hour' FROM generate_series(1, 601) AS n`,
        [guildId, channelId]
      );
      expect(await store.purgeExpired('another-guild')).toBe(0);
      expect(await store.purgeExpired(guildId)).toBe(601);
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
      await pool.query('DELETE FROM app_private.community_memory_consent WHERE guild_id = $1', [
        guildId
      ]);
      await pool.end();
    }
  }
);
