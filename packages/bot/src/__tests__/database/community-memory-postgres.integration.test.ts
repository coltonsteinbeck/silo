import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { Pool } from 'pg';
import { CommunityMemoryStore } from '../../database/community-memory';
import { PostgresAdapter } from '../../database/postgres';

const input = process.env.SILO_COMMUNITY_TEST_DATABASE_URL;

function disposableMemoryDatabase(): string {
  const url = new URL(input!);
  const loopback = Object.values(networkInterfaces())
    .flat()
    .some(
      address => address?.internal && address.family === 'IPv4' && address.address === url.hostname
    );
  if (!loopback || !url.port || !/^\/silo_regression_[a-f0-9]{32}$/.test(url.pathname)) {
    throw new Error('Community memory integration requires a disposable test database');
  }

  return url.href;
}

test.skipIf(!input)(
  'community memory defaults eligible sources on and durably honors member opt-out',
  async () => {
    const pool = new Pool({
      connectionString: disposableMemoryDatabase(),
      connectionTimeoutMillis: 3000
    });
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
      expect(await store.setChannel(guildId, channelId, 'manual')).toBe(true);
      expect(await store.setChannel(guildId, channelId, 'automatic', true)).toBe(false);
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

test.skipIf(!input)(
  'personal memory enforces count and UTF-8 byte caps across concurrent writes',
  async () => {
    const db = new PostgresAdapter(disposableMemoryDatabase());
    const byCount = randomUUID();
    const byBytes = randomUUID();
    const insert = (user: string, content: string, count = 1) =>
      db.pool.query(
        `INSERT INTO user_memory (user_id, memory_content, context_type)
     SELECT $1, $2, 'preference' FROM generate_series(1,$3::integer)`,
        [user, content, count]
      );
    try {
      await insert(byCount, 'short memory', 99);
      const writes = await Promise.allSettled([
        insert(byCount, 'first'),
        insert(byCount, 'second')
      ]);
      expect(writes.filter(w => w.status === 'fulfilled')).toHaveLength(1);
      expect(writes.find(w => w.status === 'rejected')).toMatchObject({
        status: 'rejected',
        reason: { code: '23514' }
      });
      expect(await db.getUserMemoryCount(byCount)).toBe(100);
      await expect(insert(byBytes, 'é'.repeat(2049))).rejects.toMatchObject({ code: '23514' });
      await insert(byBytes, 'é'.repeat(2048), 32);
      await expect(insert(byBytes, 'x')).rejects.toMatchObject({ code: '23514' });
      expect(await db.getUserMemoryCount(byBytes)).toBe(32);
    } finally {
      await db.pool.query('DELETE FROM user_memory WHERE user_id = ANY($1::text[])', [
        [byCount, byBytes]
      ]);
      await db.disconnect();
    }
  }
);

test.skipIf(!input)(
  'memory reads and cleanup honor personal expiry and a shortened server policy',
  async () => {
    const db = new PostgresAdapter(disposableMemoryDatabase());
    const userId = randomUUID(),
      guildId = randomUUID();
    try {
      const personal = await db.pool.query(
        `INSERT INTO user_memory(user_id, memory_content, context_type, created_at,expires_at)
       VALUES ($1, 'normal', 'preference', now(), NULL),
              ($1, 'maximum', 'preference', now(), now() + interval '400 days'),
              ($1, 'expired', 'preference', now() - interval '31 days', NULL)
       RETURNING memory_content, (expires_at::date - created_at::date) AS days`,
        [userId]
      );
      expect(personal.rows).toEqual([
        { memory_content: 'normal', days: 30 },
        { memory_content: 'maximum', days: 365 },
        { memory_content: 'expired', days: 30 }
      ]);
      await db.pool.query(
        'INSERT INTO server_config(guild_id,memory_retention_days) VALUES ($1,30)',
        [guildId]
      );
      const server = await db.pool.query(
        `INSERT INTO server_memory
      (server_id,user_id,memory_content,created_at,expires_at)
      VALUES ($1,$2,'previously visible',now() - interval '10 days',now() + interval '300 days'),
             ($1,$2,'current',now(),NULL)
      RETURNING (expires_at::date - created_at::date) AS days`,
        [guildId, userId]
      );
      expect(server.rows).toEqual([{ days: 30 }, { days: 30 }]);
      await db.pool.query(
        'UPDATE server_config SET memory_retention_days = 3 WHERE guild_id = $1',
        [guildId]
      );
      await db.pool.query(
        'UPDATE server_config SET memory_retention_days = 90 WHERE guild_id = $1',
        [guildId]
      );
      const shortened = await db.pool.query(
        'SELECT (expires_at::date - created_at::date) AS days FROM server_memory WHERE server_id = $1',
        [guildId]
      );
      expect(shortened.rows).toEqual([{ days: 3 }, { days: 3 }]);
      expect((await db.getServerMemories(guildId)).map(m => m.memoryContent)).toEqual(['current']);
      expect(await db.getUserMemoryCount(userId)).toBe(2);
      expect((await db.getUserMemories(userId)).map(m => m.memoryContent).sort()).toEqual([
        'maximum',
        'normal'
      ]);
      await db.cleanupExpiredMemories();
      expect(
        (
          await db.pool.query('SELECT count(*)::int AS n FROM user_memory WHERE user_id=$1', [
            userId
          ])
        ).rows[0].n
      ).toBe(2);
      expect(
        (
          await db.pool.query('SELECT count(*)::int AS n FROM server_memory WHERE server_id=$1', [
            guildId
          ])
        ).rows[0].n
      ).toBe(1);
    } finally {
      await db.pool.query('DELETE FROM user_memory WHERE user_id=$1', [userId]);
      await db.pool.query('DELETE FROM server_memory WHERE server_id=$1', [guildId]);
      await db.pool.query('DELETE FROM server_config WHERE guild_id=$1', [guildId]);
      await db.disconnect();
    }
  }
);

test.skipIf(!input)('memory lists and similarity searches never transfer embeddings', async () => {
  const pool = new Pool({ connectionString: disposableMemoryDatabase() });
  const client = await pool.connect();
  try {
    // Inspect the database result before the adapter strips unrecognized fields.
    const fields: string[][] = [];
    const db = Object.create(PostgresAdapter.prototype) as PostgresAdapter;
    Object.defineProperty(db, 'pool', {
      value: {
        async query(sql: string, args: unknown[]) {
          const result = await client.query(sql, args);
          fields.push(result.fields.map(field => field.name));
          return result;
        }
      }
    });
    await client.query(`
      CREATE TEMP TABLE user_memory AS SELECT * FROM public.user_memory WITH NO DATA;
      CREATE TEMP TABLE server_memory AS SELECT * FROM public.server_memory WITH NO DATA;
      INSERT INTO pg_temp.user_memory (id,user_id,memory_content,context_type,metadata,expires_at,created_at,updated_at,embedding)
      SELECT gen_random_uuid(),owner,body,kind,'{}',expiry,now(),now(),array_fill(1::real,ARRAY[1536])::vector
      FROM (VALUES ('u','current','preference',now()+interval '1 day'),
                   ('u','expired','preference',now()-interval '1 day'),
                   ('other','private','preference',now()+interval '1 day')) AS m(owner,body,kind,expiry);
      INSERT INTO pg_temp.server_memory (id,server_id,user_id,memory_content,title,context_type,metadata,expires_at,created_at,updated_at,embedding)
      SELECT id,user_id,'author',memory_content,'fixture','fact',metadata,expires_at,created_at,updated_at,embedding FROM pg_temp.user_memory
    `);
    const vector = Array<number>(1536).fill(1);
    for (const filtered of [false, true]) {
      const userType = filtered ? 'preference' : undefined;
      const serverType = filtered ? 'fact' : undefined;
      const personal = await db.getUserMemories('u', userType);
      const server = await db.getServerMemories('u', serverType);
      expect(personal).toMatchObject([{ userId: 'u', memoryContent: 'current' }]);
      expect(server).toMatchObject([
        { serverId: 'u', userId: 'author', memoryContent: 'current', title: 'fixture' }
      ]);
      expect(await db.searchUserMemoriesByEmbedding('u', vector, userType)).toEqual([
        { ...personal[0]!, similarity: 1 }
      ]);
      expect(await db.searchServerMemoriesByEmbedding('u', vector, serverType)).toEqual([
        { ...server[0]!, similarity: 1 }
      ]);
    }
    expect(fields).toHaveLength(8);
    for (const names of fields) expect(names).not.toContain('embedding');
  } finally {
    client.release();
    await pool.end();
  }
});
