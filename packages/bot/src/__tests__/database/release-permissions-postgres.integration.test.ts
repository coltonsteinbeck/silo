import { expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { Pool } from 'pg';
import type { Client } from 'discord.js';
import { guildManager } from '../../security/guild-manager';
import { deploymentDetector } from '../../security/deployment';
import { AdminAdapter } from '../../database/admin-adapter';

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
    } finally {
      config.mockRestore();
      const ids = guilds.map(g => g.guildId);
      await pool.query('DELETE FROM guild_registry WHERE guild_id=ANY($1::text[])', [ids]);
      await pool.query('DELETE FROM guild_waitlist WHERE guild_id=ANY($1::text[])', [ids]);
      await pool.end();
    }
  }
);
