import { execFileSync } from 'node:child_process';
import { describe, expect, spyOn, test } from 'bun:test';
import { localMediaSafety, unavailable, denied } from '../../services/local-media-safety';
import { randomUUID } from 'node:crypto';
import { billedModelIds, defaultModels, reportedModelIds } from '@silo/core';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgresAdapter } from '../../database/postgres';
import { AdminAdapter } from '../../database/admin-adapter';
import { ProviderQuotaJournal } from '../../middleware/provider-quota-journal';
import { openLocalQuotaJournal } from '../../database/local-quota-journal';
import { settleVoiceQuotaOnLeaseLoss, VoiceQuotaJournal } from '../../voice/quota-journal';
import { Pool, type PoolClient } from 'pg';
import { readdirSync, readFileSync } from 'node:fs';

const RUN_DATABASE_TESTS = process.env.RUN_QUOTA_DB_TESTS === 'true';

type QuotaLimits = {
  textTokens: number;
  images: number;
  voiceMinutes: number;
  visionTokens: number;
  videoTokens: number;
};

type ReserveRow = {
  idempotency_key: string;
  status: 'reserved' | 'attempted' | 'committed' | 'released';
  allowed: boolean;
  reason: string | null;
  requested_amount: number;
  reserved_amount: number;
  remaining: number | null;
  user_limit: number | null;
  guild_limit: number | null;
  usage_date: string | Date;
  quota_exempt: boolean;
};

type LifecycleRow = {
  idempotency_key: string;
  status: 'reserved' | 'attempted' | 'committed' | 'released';
  reserved_amount: number;
  actual_amount: number | null;
  usage_date: string | Date;
  idempotent: boolean;
};

const generousLimits: QuotaLimits = {
  textTokens: 100,
  images: 10,
  voiceMinutes: 100,
  visionTokens: 100,
  videoTokens: 100
};

const zeroLimits: QuotaLimits = {
  textTokens: 0,
  images: 0,
  voiceMinutes: 0,
  visionTokens: 0,
  videoTokens: 0
};

function localConnectionString(): string {
  const connectionString = process.env.QUOTA_TEST_DATABASE_URL;
  if (!connectionString) throw new Error('QUOTA_TEST_DATABASE_URL is required');
  const parsed = new URL(connectionString);
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname.toLowerCase()) ||
    ['/', '/postgres', '/template0', '/template1'].includes(parsed.pathname)
  ) {
    throw new Error('Quota integration tests refuse to mutate a non-loopback database');
  }
  return connectionString;
}

test('quota database tests require an explicit dedicated local database', () => {
  const previous = process.env.QUOTA_TEST_DATABASE_URL;
  try {
    delete process.env.QUOTA_TEST_DATABASE_URL;
    expect(localConnectionString).toThrow('QUOTA_TEST_DATABASE_URL is required');
    process.env.QUOTA_TEST_DATABASE_URL = 'postgresql://example.invalid/fixture';
    expect(localConnectionString).toThrow('non-loopback database');
  } finally {
    if (previous === undefined) delete process.env.QUOTA_TEST_DATABASE_URL;
    else process.env.QUOTA_TEST_DATABASE_URL = previous;
  }
});

async function openPool(): Promise<Pool> {
  const pool = new Pool({
    connectionString: localConnectionString(),
    connectionTimeoutMillis: 3_000,
    max: 8
  });
  await pool.query('SELECT 1');
  return pool;
}

async function assertMigrationInstalled(pool: Pool): Promise<void> {
  const result = await pool.query<{
    reserve: string | null;
    recordActual: string | null;
    reconcile: string | null;
  }>(
    `SELECT
       to_regprocedure(
         'public.reserve_quota_usage(text,text,text,text,text,integer,integer)'
       )::text AS reserve,
       to_regprocedure(
         'public.reconcile_expired_quota_reservations(integer)'
       )::text AS reconcile,
       to_regprocedure(
         'public.record_quota_usage_actual(text,integer)'
       )::text AS "recordActual"`
  );
  expect(result.rows[0]?.reserve).not.toBeNull();
  expect(result.rows[0]?.recordActual).not.toBeNull();
  expect(result.rows[0]?.reconcile).not.toBeNull();
}

async function installFixture(
  pool: Pool,
  guildId: string,
  guildLimits: QuotaLimits,
  userLimits: QuotaLimits = guildLimits,
  quotaExempt = false
): Promise<void> {
  await pool.query(
    `INSERT INTO public.guild_quotas (
       guild_id,
       daily_text_tokens,
       daily_images,
       daily_voice_minutes,
       daily_vision_tokens,
       daily_video_tokens,
       quota_exempt
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (guild_id) DO UPDATE SET
       daily_text_tokens = EXCLUDED.daily_text_tokens,
       daily_images = EXCLUDED.daily_images,
       daily_voice_minutes = EXCLUDED.daily_voice_minutes,
       daily_vision_tokens = EXCLUDED.daily_vision_tokens,
       daily_video_tokens = EXCLUDED.daily_video_tokens,
       quota_exempt = EXCLUDED.quota_exempt`,
    [
      guildId,
      guildLimits.textTokens,
      guildLimits.images,
      guildLimits.voiceMinutes,
      guildLimits.visionTokens,
      guildLimits.videoTokens,
      quotaExempt
    ]
  );

  await pool.query(
    `INSERT INTO public.role_tier_quotas (
       guild_id,
       role_tier,
       text_tokens,
       images,
       voice_minutes,
       vision_tokens,
       video_tokens
     ) VALUES ($1, 'member', $2, $3, $4, $5, $6)
     ON CONFLICT (guild_id, role_tier) DO UPDATE SET
       text_tokens = EXCLUDED.text_tokens,
       images = EXCLUDED.images,
       voice_minutes = EXCLUDED.voice_minutes,
       vision_tokens = EXCLUDED.vision_tokens,
       video_tokens = EXCLUDED.video_tokens`,
    [
      guildId,
      userLimits.textTokens,
      userLimits.images,
      userLimits.voiceMinutes,
      userLimits.visionTokens,
      userLimits.videoTokens
    ]
  );
}

async function cleanupFixtures(pool: Pool, guildIds: string[]): Promise<void> {
  if (guildIds.length === 0) return;
  for (const table of [
    'quota_usage_reservations',
    'usage_tracking',
    'guild_daily_usage',
    'role_tier_quotas',
    'guild_quotas'
  ]) {
    await pool.query(`DELETE FROM public.${table} WHERE guild_id = ANY($1::text[])`, [guildIds]);
  }
}

async function reserve(
  queryable: Pool | PoolClient,
  params: {
    key: string;
    guildId: string;
    userId: string;
    resource: string;
    requested: number;
    minimum: number;
  }
): Promise<ReserveRow> {
  const result = await queryable.query<ReserveRow>(
    `SELECT *
     FROM public.reserve_quota_usage($1, $2, $3, 'member', $4, $5, $6)`,
    [params.key, params.guildId, params.userId, params.resource, params.requested, params.minimum]
  );
  if (!result.rows[0]) throw new Error('reserve_quota_usage returned no row');
  return result.rows[0];
}

async function lifecycle(
  queryable: Pool | PoolClient,
  functionName: 'mark_quota_usage_attempted' | 'commit_quota_usage' | 'release_quota_usage',
  key: string,
  value?: number | string
): Promise<LifecycleRow> {
  const parameters = value === undefined ? [key] : [key, value];
  const placeholders = value === undefined ? '$1' : '$1, $2';
  const result = await queryable.query<LifecycleRow>(
    `SELECT * FROM public.${functionName}(${placeholders})`,
    parameters
  );
  if (!result.rows[0]) throw new Error(`${functionName} returned no row`);
  return result.rows[0];
}

describe.skipIf(!RUN_DATABASE_TESTS)('atomic quota reservations on local Postgres', () => {
  test('a guild can share its daily allowance without granting exempt or disabled access', async () => {
    const pool = await openPool();
    const target = randomUUID(),
      other = randomUUID();
    const limited = { ...generousLimits, textTokens: 2, voiceMinutes: 0 };
    const request = (
      guildId: string,
      userId: string,
      requested: number,
      resource = 'text_tokens'
    ) =>
      reserve(pool, {
        key: randomUUID(),
        guildId,
        userId,
        resource,
        requested,
        minimum: requested
      });
    try {
      for (const id of [target, other]) await installFixture(pool, id, generousLimits, limited);
      expect((await request(target, 'one', 3)).allowed).toBe(false);
      await pool.query(
        "UPDATE role_tier_quotas SET text_tokens = $2 WHERE guild_id=$1 AND role_tier='member' AND text_tokens>0",
        [target, generousLimits.textTokens]
      );
      const shared = await request(target, 'one', 99);
      expect(shared).toMatchObject({
        allowed: true,
        quota_exempt: false,
        reserved_amount: 99,
        remaining: 1
      });
      expect((await request(target, 'two', 2)).allowed).toBe(false);
      expect((await request(target, 'two', 1, 'voice_minutes')).allowed).toBe(false);
      expect((await request(other, 'one', 3)).allowed).toBe(false);
      await lifecycle(pool, 'mark_quota_usage_attempted', shared.idempotency_key);
      await lifecycle(pool, 'commit_quota_usage', shared.idempotency_key, 4);
      const usage = await pool.query(
        "SELECT text_tokens_used FROM usage_tracking WHERE guild_id=$1 AND user_id='one'",
        [target]
      );
      expect(Number(usage.rows[0].text_tokens_used)).toBe(4);
      await installFixture(pool, target, generousLimits, limited);
      expect((await request(target, 'one', 3)).allowed).toBe(false);
      expect((await request(target, 'two', 2)).allowed).toBe(true);
    } finally {
      await cleanupFixtures(pool, [target, other]);
      await pool.end();
    }
  });

  test('concurrent overrides preserve the 24-hour admin cooldown during ordinary quota admission', async () => {
    const pool = await openPool();
    const guildId = 'override-concurrency-' + randomUUID();
    const admin = new AdminAdapter(pool);
    try {
      await installFixture(pool, guildId, generousLimits);
      const [overrides, reservation] = await Promise.all([
        Promise.allSettled([
          admin.applyQuotaOverride(guildId, 'admin', 'member'),
          admin.applyQuotaOverride(guildId, 'admin', 'member')
        ]),
        reserve(pool, {
          key: randomUUID(),
          guildId,
          userId: 'member',
          resource: 'images',
          requested: 1,
          minimum: 1
        })
      ]);
      expect(reservation.allowed).toBe(true);
      expect(overrides.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = overrides.find(result => result.status === 'rejected');
      expect(rejected?.status === 'rejected' && String(rejected.reason)).toContain('cooldown');
      expect(
        (await pool.query('SELECT 1 FROM quota_override_audit WHERE guild_id = $1', [guildId]))
          .rowCount
      ).toBe(1);
    } finally {
      await pool.query('DELETE FROM quota_override_audit WHERE guild_id = $1', [guildId]);
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
    }
  });

  test('voice replay timeouts discard the stalled PostgreSQL connection', async () => {
    const pool = await openPool();
    const guildId = `quota-timeout-${randomUUID()}`;
    const key = `speak-${randomUUID()}`;
    const lockingClient = await pool.connect();
    try {
      await installFixture(pool, guildId, generousLimits);
      await reserve(pool, {
        key,
        guildId,
        userId: 'voice-user',
        resource: 'voice_minutes',
        requested: 10,
        minimum: 1
      });
      await lifecycle(pool, 'mark_quota_usage_attempted', key);
      await lockingClient.query('BEGIN');
      await lockingClient.query(
        'SELECT 1 FROM public.quota_usage_reservations WHERE idempotency_key = $1 FOR UPDATE',
        [key]
      );
      const removed = Promise.withResolvers<void>();
      pool.once('remove', () => removed.resolve());
      const admin = new AdminAdapter(pool);
      await expect(admin.commitQuotaUsage(key, 2, 250)).rejects.toThrow('Query read timeout');
      await removed.promise;
      expect(pool.totalCount).toBe(1);
      await lockingClient.query('ROLLBACK');
      expect(await admin.commitQuotaUsage(key, 2, 250)).toMatchObject({
        status: 'committed',
        actualAmount: 2
      });
    } finally {
      await lockingClient.query('ROLLBACK');
      lockingClient.release();
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
    }
  });

  test('quota admission times out in PostgreSQL without leaving a reservation', async () => {
    const pool = await openPool();
    const lock = await pool.connect();
    const guildId = 'admission-timeout-' + randomUUID();
    const key = randomUUID();
    const request = {
      idempotencyKey: key,
      guildId,
      userId: 'image-user',
      roleTier: 'member',
      resource: 'images',
      requestedAmount: 1,
      minimumAmount: 1
    } as const;
    try {
      await installFixture(pool, guildId, generousLimits);
      await lock.query('BEGIN');
      await lock.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('silo:quota-reservation:' || $1, 0))",
        [key]
      );
      const admin = new AdminAdapter(pool);
      await expect(admin.reserveQuotaUsage(request)).rejects.toMatchObject({ code: '57014' });
      await lock.query('ROLLBACK');
      const rows = await pool.query(
        'SELECT 1 FROM quota_usage_reservations WHERE idempotency_key = $1',
        [key]
      );
      expect(rows.rowCount).toBe(0);
      expect(await admin.reserveQuotaUsage(request)).toMatchObject({
        allowed: true,
        status: 'reserved'
      });
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
    }
  }, 15_000);

  test('lease-loss settlement reaches an unlocked guild behind twenty blocked keys', async () => {
    const pool = await openPool();
    const locking = await pool.connect();
    const guilds = Array.from({ length: 21 }, () => randomUUID());
    const measurements: [string, number][] = guilds.map(guildId => [guildId + '-voice', 2]);
    const imageKey = randomUUID();
    const readyGuild = guilds.at(-1)!;
    try {
      for (const [index, guildId] of guilds.entries()) {
        await installFixture(pool, guildId, generousLimits);
        const key = measurements[index]![0];
        await reserve(pool, {
          key,
          guildId,
          userId: 'voice-user',
          resource: 'voice_minutes',
          requested: 10,
          minimum: 1
        });
        await lifecycle(pool, 'mark_quota_usage_attempted', key);
      }
      await reserve(pool, {
        key: imageKey,
        guildId: readyGuild,
        userId: 'image-user',
        resource: 'images',
        requested: 1,
        minimum: 1
      });
      await lifecycle(pool, 'mark_quota_usage_attempted', imageKey);
      await locking.query('BEGIN');
      await locking.query(
        'SELECT 1 FROM public.guild_daily_usage WHERE guild_id = ANY($1) FOR UPDATE',
        [guilds.slice(0, -1)]
      );
      settleVoiceQuotaOnLeaseLoss(
        { connectionString: localConnectionString(), ssl: false },
        measurements,
        [
          {
            kind: 'rejected',
            key: imageKey,
            guild: readyGuild,
            user: 'image-user',
            status: 404,
            request_id: 'req_lease_loss_fixture'
          }
        ]
      );
      expect(
        (
          await pool.query(
            'SELECT status, actual_amount FROM public.quota_usage_reservations WHERE idempotency_key = $1',
            [measurements.at(-1)![0]]
          )
        ).rows
      ).toEqual([{ status: 'committed', actual_amount: 2 }]);
      expect(
        (
          await pool.query(
            'SELECT status FROM public.quota_usage_reservations WHERE idempotency_key = $1',
            [imageKey]
          )
        ).rows
      ).toEqual([{ status: 'released' }]);
    } finally {
      await locking.query('ROLLBACK');
      locking.release();
      await cleanupFixtures(pool, guilds);
      await pool.end();
    }
  }, 15_000);

  test('recovers undispatched voice starts and gives late measurements precedence', async () => {
    const pool = await openPool();
    const directory = mkdtempSync(join(tmpdir(), 'silo-voice-start-'));
    const guildId = `quota-voice-${randomUUID()}`;
    const admin = new AdminAdapter(pool);
    const app = 'voice-start-test';
    const key = (suffix: string) => `${guildId}-${suffix}`;
    try {
      await installFixture(pool, guildId, generousLimits);
      const databaseId = await admin.getVoiceQuotaDatabaseId();
      const journal = new VoiceQuotaJournal(admin, app, databaseId, directory);
      for (const suffix of ['cancelled', 'abandoned', 'measured']) {
        await reserve(pool, {
          key: key(suffix),
          guildId,
          userId: `user-${suffix}`,
          resource: 'voice_minutes',
          requested: 10,
          minimum: 1
        });
        journal.begin(key(suffix));
        await lifecycle(pool, 'mark_quota_usage_attempted', key(suffix));
        if (suffix !== 'cancelled') journal.authorize(key(suffix), 10);
      }
      const expired = Date.now() + 15 * 60_000;
      await journal.flush(expired);
      const read = async () =>
        (
          await pool.query(
            `SELECT idempotency_key, status, actual_amount FROM public.quota_usage_reservations
         WHERE guild_id = $1 ORDER BY idempotency_key`,
            [guildId]
          )
        ).rows;
      expect((await read()).map(row => row.status)).toEqual([
        'attempted',
        'attempted',
        'attempted'
      ]);
      chmodSync(directory, 0o755);
      journal.record(key('measured'), 2);
      journal.finishOnLeaseLoss(measurements =>
        settleVoiceQuotaOnLeaseLoss({ connectionString: localConnectionString(), ssl: false }, [
          [key('missing'), 1],
          ...measurements
        ])
      );
      expect((await read())[2]).toMatchObject({ status: 'committed', actual_amount: 2 });
      chmodSync(directory, 0o700);
      const restarted = new VoiceQuotaJournal(admin, app, databaseId, directory);
      await restarted.flush(expired);
      await restarted.flush(expired);
      expect(await read()).toEqual([
        { idempotency_key: key('abandoned'), status: 'attempted', actual_amount: null },
        { idempotency_key: key('cancelled'), status: 'released', actual_amount: null },
        { idempotency_key: key('measured'), status: 'committed', actual_amount: 2 }
      ]);
      journal.record(key('abandoned'), 3);
      await restarted.flush(expired + 1);
      expect((await read())[0]).toMatchObject({
        idempotency_key: key('abandoned'),
        status: 'committed',
        actual_amount: 3
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
    }
  });

  test('recovers the journaled voice amount after PostgreSQL settlement fails and the worker restarts', async () => {
    const pool = await openPool();
    const directory = mkdtempSync(join(tmpdir(), 'silo-voice-quota-'));
    const guildId = `quota-voice-${randomUUID()}`;
    const userId = 'voice-user';
    const key = `speak-${randomUUID()}`;
    const admin = new AdminAdapter(pool);
    const application = 'voice-quota-test';
    try {
      const databaseId = await admin.getVoiceQuotaDatabaseId();
      await installFixture(pool, guildId, generousLimits);
      const held = await reserve(pool, {
        key,
        guildId,
        userId,
        resource: 'voice_minutes',
        requested: 10,
        minimum: 1
      });
      await lifecycle(pool, 'mark_quota_usage_attempted', key);
      const unavailable = new VoiceQuotaJournal(
        {
          recoverVoiceQuotaStart: admin.recoverVoiceQuotaStart.bind(admin),
          getVoiceQuotaReservation: admin.getVoiceQuotaReservation.bind(admin),
          commitQuotaUsage: async () => {
            throw new Error('database unavailable');
          }
        },
        application,
        databaseId,
        directory
      );
      unavailable.record(key, 2);
      await unavailable.flush();
      await pool.query(
        `UPDATE public.quota_usage_reservations
         SET created_at = NOW() - INTERVAL '3 hours', expires_at = NOW() - INTERVAL '1 second'
         WHERE idempotency_key = $1`,
        [key]
      );

      // A fresh admission and the scheduled reconciler must both leave the measurement pending.
      await reserve(pool, {
        key: `${key}-next`,
        guildId,
        userId,
        resource: 'voice_minutes',
        requested: 1,
        minimum: 1
      });
      await pool.query('SELECT * FROM public.reconcile_expired_quota_reservations(100)');
      const inspect = async () =>
        (
          await pool.query(
            `SELECT status, actual_amount, reported_actual_amount
         FROM public.quota_usage_reservations WHERE idempotency_key = $1`,
            [key]
          )
        ).rows[0];
      expect(await inspect()).toEqual({
        status: 'attempted',
        actual_amount: null,
        reported_actual_amount: null
      });

      const restored = new VoiceQuotaJournal(
        admin,
        application,
        await admin.getVoiceQuotaDatabaseId(),
        directory
      );
      await restored.flush(Date.now() + 61_000);
      await restored.flush(Date.now() + 61_000);
      expect(await inspect()).toEqual({
        status: 'committed',
        actual_amount: 2,
        reported_actual_amount: 2
      });
      const counters = await pool.query(
        `SELECT u.voice_minutes_used, u.voice_requests, g.total_voice_minutes
         FROM public.usage_tracking u JOIN public.guild_daily_usage g USING (guild_id, usage_date)
         WHERE u.guild_id = $1 AND u.user_id = $2 AND u.usage_date = $3`,
        [guildId, userId, held.usage_date]
      );
      expect(counters.rows[0]).toEqual({
        voice_minutes_used: 2,
        voice_requests: 1,
        total_voice_minutes: 2
      });
    } finally {
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('retires a voice measurement when its restored reservation is still reserved', async () => {
    const pool = await openPool();
    const directory = mkdtempSync(join(tmpdir(), 'silo-voice-quota-retire-'));
    const guildId = `quota-voice-restore-${randomUUID()}`;
    const key = `speak-${randomUUID()}`;
    const store = new AdminAdapter(pool);
    try {
      await installFixture(pool, guildId, generousLimits);
      expect(
        (
          await reserve(pool, {
            key,
            guildId,
            userId: 'voice-user',
            resource: 'voice_minutes',
            requested: 10,
            minimum: 1
          })
        ).allowed
      ).toBe(true);
      const journal = new VoiceQuotaJournal(
        store,
        'fixture-app',
        await store.getVoiceQuotaDatabaseId(),
        directory
      );
      journal.record(key, 2);
      await journal.flush();
      expect(await store.getVoiceQuotaReservation(key)).toEqual({
        status: 'reserved',
        actualAmount: null
      });
      const filename = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
      const db = openLocalQuotaJournal(join(directory, filename));
      try {
        expect(db.query('SELECT minutes, reservation_status FROM unsettled').all()).toEqual([
          { minutes: 2, reservation_status: 'reserved' }
        ]);
        expect(db.query('SELECT * FROM pending').all()).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('seeds token pricing for the Flare alias and snapshot', async () => {
    const pool = await openPool();
    const store = new AdminAdapter(pool);
    try {
      for (const model of ['gpt-image-2.5-flare', 'gpt-image-2.5-flare-2026-09-08']) {
        expect(
          await store.calculateEventCost({
            provider: 'openai',
            model,
            inputTokens: 1100,
            imageInputTokens: 1000,
            outputTokens: 2000,
            images: 1
          })
        ).toBeCloseTo(0.0685, 6);
      }
      const receipts = await pool.query(`
        SELECT receipt.applied_rate = to_jsonb(rate) AS matches
          FROM app_private.pricing_migration_receipts receipt
          JOIN public.provider_pricing rate ON rate.id = receipt.rate_id
         WHERE receipt.migration_name = '20261129165058_seed_openai_flare_token_pricing.sql'
      `);
      expect(receipts.rows).toEqual([{ matches: true }, { matches: true }]);
    } finally {
      await pool.end();
    }
  });

  test('prices each catalog alias and reported snapshot from migrated PostgreSQL', async () => {
    const pool = await openPool();
    const store = new AdminAdapter(pool);
    const occurredAt = new Date('2026-12-06T12:00:00Z');
    try {
      for (const { provider, model, pricing } of billedModelIds) {
        const usage =
          pricing === 'image_tokens'
            ? { images: 1, inputTokens: 1500, imageInputTokens: 500, outputTokens: 1000 }
            : pricing === 'image'
              ? { images: 1 }
              : { inputTokens: 1000, outputTokens: 1000 };
        const expected =
          pricing === 'image_tokens'
            ? 0.039
            : pricing === 'image'
              ? 0.02
              : provider === 'openai'
                ? 0.0006
                : 0.00375;
        expect(await store.calculateEventCost({ provider, model, occurredAt, ...usage })).toBe(
          expected
        );
        expect(await store.calculateEventCost({ provider, model, ...usage })).not.toBeNull();
      }
    } finally {
      await pool.end();
    }
  });

  test('requires one effective and complete price after migration replay', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const store = new AdminAdapter(client as unknown as Pool);
    const occurredAt = new Date('2026-12-06T12:00:00Z');
    const provider = 'pricing-fixture';
    const usage = { provider, occurredAt, inputTokens: 1000, outputTokens: 1000 };
    const insert = (
      model: string,
      input: string | null,
      from = '2026-10-01',
      to: string | null = null
    ) =>
      client.query(
        `INSERT INTO provider_pricing
           (provider, model, input_cost_per_1k, output_cost_per_1k, effective_from, effective_to)
         VALUES ($1, $2, $3, 0.001, $4::date, $5::date)`,
        [provider, model, input, from, to]
      );
    try {
      await client.query('BEGIN');
      await insert('future', '0.005', '2027-01-01');
      await insert('expired', '0.005', '2026-10-01', '2026-11-01');
      await insert('deleted', '0.005');
      await client.query('DELETE FROM provider_pricing WHERE provider = $1 AND model = $2', [
        provider,
        'deleted'
      ]);
      await client.query(`
        SELECT 1;
        -- INSERT INTO provider_pricing (provider, model, input_cost_per_1k, output_cost_per_1k)
        -- VALUES ('pricing-fixture', 'comment-only', 0.005, 0.001);
      `);
      await insert('conflict', '0.005');
      await insert('conflict', '0.007', '2026-11-01');
      await insert('missing-rate', null);
      await insert('negative', '-0.005');
      await insert('nan', 'NaN');
      const models = [
        'future',
        'expired',
        'deleted',
        'comment-only',
        'conflict',
        'missing-rate',
        'negative',
        'nan'
      ];
      for (const model of models) {
        expect(await store.calculateEventCost({ ...usage, model })).toBeNull();
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test('cost refresh survives an idle transaction disconnect between queries', async () => {
    const pool = await openPool();
    const store = new AdminAdapter(pool);
    const ids = [randomUUID(), randomUUID()];
    const upsert = store.upsertGuildCostSummaries.bind(store);
    try {
      spyOn(store, 'upsertGuildCostSummaries').mockImplementationOnce(async (guilds, db) => {
        const client = db as PoolClient;
        const closed = new Promise<void>(resolve => client.once('end', resolve));
        await client.query("SET LOCAL idle_in_transaction_session_timeout = '50ms'");
        await closed;
        await upsert(guilds, client);
      });
      await expect(store.refreshGuildCostSummaries(ids)).rejects.toThrow();
      await store.refreshGuildCostSummaries(ids);
      const rows = await pool.query('SELECT 1 FROM guild_cost_summary WHERE guild_id = ANY($1)', [
        ids
      ]);
      expect(rows.rowCount).toBe(2);
    } finally {
      await pool.query('DELETE FROM guild_cost_summary WHERE guild_id = ANY($1)', [ids]);
      await pool.end();
    }
  });

  test('cost refresh isolates locked rows and rejects a stale concurrent snapshot', async () => {
    const pool = await openPool();
    const writer = await pool.connect();
    const ids = [randomUUID(), randomUUID()];
    const store = new AdminAdapter(pool);
    const totals = async () =>
      (
        await pool.query(
          'SELECT total_input_tokens FROM guild_cost_summary WHERE guild_id = ANY($1) ORDER BY total_input_tokens',
          [ids]
        )
      ).rows.map(row => row.total_input_tokens);
    try {
      await store.refreshGuildCostSummaries(ids);
      await pool.query(
        'UPDATE guild_cost_summary SET total_input_tokens = 10 WHERE guild_id = ANY($1)',
        [ids]
      );
      await writer.query('BEGIN');
      await writer.query('SELECT 1 FROM guild_cost_summary WHERE guild_id = $1 FOR UPDATE', [
        ids[1]
      ]);
      await expect(store.refreshGuildCostSummaries(ids)).rejects.toMatchObject({ code: '55P03' });
      expect(await totals()).toEqual(['10', '10']);
      await store.refreshGuildCostSummaries([ids[0]!]);
      expect(await totals()).toEqual(['0', '10']);
      await writer.query('ROLLBACK');

      // Commit another writer's update between the scheduled read and upsert.
      const upsert = store.upsertGuildCostSummaries.bind(store);
      spyOn(store, 'upsertGuildCostSummaries').mockImplementationOnce(async (guilds, db) => {
        await writer.query(
          'UPDATE guild_cost_summary SET total_input_tokens = 20 WHERE guild_id = $1',
          [ids[1]]
        );
        await upsert(guilds, db);
      });
      await expect(store.refreshGuildCostSummaries(ids)).rejects.toMatchObject({ code: '40001' });
      expect(await totals()).toEqual(['0', '20']);
      await store.refreshGuildCostSummaries(ids);
      expect(await totals()).toEqual(['0', '0']);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
      await pool.query('DELETE FROM guild_cost_summary WHERE guild_id = ANY($1)', [ids]);
      await pool.end();
    }
  });

  test('prices analytics at the event date and retains unknown costs in the summary', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const store = new AdminAdapter(client as unknown as Pool);
    const guildId = `unknown-cost-${randomUUID()}`;
    const model = 'gpt-image-2.5-flare';
    const event = {
      guildId,
      userId: `user-${randomUUID()}`,
      eventType: 'command',
      command: 'draw',
      provider: 'openai',
      model,
      success: true
    } as const;
    try {
      await client.query('BEGIN');
      await client.query(
        `
        INSERT INTO public.provider_pricing (provider, model, effective_from, image_cost)
        VALUES ('openai', $1, DATE '2099-01-01', 0.123)
      `,
        [model]
      );
      expect(
        await store.calculateEventCost({
          provider: 'openai',
          model,
          inputTokens: 1100,
          imageInputTokens: 1000,
          outputTokens: 2000,
          images: 1,
          occurredAt: new Date('2026-11-29T00:00:00Z')
        })
      ).toBeCloseTo(0.0685, 6);
      await store.logEvent(event);
      await store.logEvent({
        ...event,
        inputTokens: 1100,
        imageInputTokens: 1000,
        outputTokens: 2000
      });
      expect(await store.getGuildCostAggregate(guildId)).toMatchObject({
        images: 2,
        totalCost: 0.0685,
        imageCostUsd: 0.0685,
        unknownCostEvents: 1
      });
      await store.upsertGuildCostSummary(guildId);
      const summary = await client.query(
        'SELECT image_cost_usd, unknown_cost_events FROM public.guild_cost_summary WHERE guild_id = $1',
        [guildId]
      );
      expect(summary.rows).toEqual([{ image_cost_usd: '0.0685', unknown_cost_events: '1' }]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test('analytics prices the reported provider and model and counts unknown snapshots', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const store = new AdminAdapter(client as unknown as Pool);
    const guildId = randomUUID();
    const event = {
      guildId,
      userId: randomUUID(),
      eventType: 'provider_usage',
      provider: 'xai',
      inputTokens: 1000,
      outputTokens: 1000,
      success: true,
      metadata: { requestedModel: defaultModels.xai.text }
    } as const;
    const unknown = [
      { command: 'chat', model: 'fixture-unpriced-text-snapshot' },
      { command: 'current-status-search', model: 'fixture-unpriced-search-snapshot' },
      { command: 'search', model: 'fixture-unpriced-slash-search-snapshot' },
      { command: 'draw', model: 'fixture-unpriced-image-snapshot' }
    ];
    try {
      await client.query('BEGIN');
      await store.logEvent({
        ...event,
        eventType: 'message_response',
        model: reportedModelIds.xaiText
      });
      for (const entry of unknown) {
        await store.logEvent({
          ...event,
          ...entry,
          metadata: {
            requestedModel:
              entry.command === 'draw' ? defaultModels.xai.image : defaultModels.xai.text
          }
        });
      }
      const events = await store.getAnalytics(guildId, new Date(Date.now() - 60_000));
      expect(events).toHaveLength(5);
      expect(events.find(entry => entry.model === reportedModelIds.xaiText)).toMatchObject({
        provider: 'xai',
        estimatedCostUsd: 0.00375,
        metadata: { requestedModel: defaultModels.xai.text }
      });
      for (const { model } of unknown) {
        const entry = events.find(observed => observed.model === model);
        expect(entry).toBeDefined();
        expect(entry?.estimatedCostUsd).toBeUndefined();
      }
      expect(await store.getGuildCostAggregate(guildId)).toMatchObject({
        totalCost: 0.00375,
        textCostUsd: 0.00375,
        unknownCostEvents: 4
      });
      await store.upsertGuildCostSummary(guildId);
      const summary = await client.query(
        'SELECT text_cost_usd, total_cost_usd, unknown_cost_events FROM guild_cost_summary WHERE guild_id = $1',
        [guildId]
      );
      expect(summary.rows).toEqual([
        { text_cost_usd: '0.0038', total_cost_usd: '0.0038', unknown_cost_events: '4' }
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test('retains usage anomaly evidence without pricing or aggregating its raw counters', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const store = new AdminAdapter(client as unknown as Pool);
    const guildId = randomUUID();
    const reportedUsage = { promptTokens: 1000, completionTokens: 10_000, totalTokens: 11_000 };
    const usageAnomaly = { reason: 'output_limit_exceeded', maxOutputTokens: 1000, reportedUsage };
    try {
      await client.query('BEGIN');
      await store.logEvent({
        guildId,
        userId: randomUUID(),
        eventType: 'message_response',
        provider: 'openai',
        model: defaultModels.openai.text,
        inputTokens: reportedUsage.promptTokens,
        outputTokens: reportedUsage.completionTokens,
        tokensUsed: reportedUsage.totalTokens,
        success: true,
        metadata: { usageAnomaly }
      });
      const events = await store.getAnalytics(guildId, new Date(Date.now() - 60_000));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        metadata: { usageAnomaly },
        inputTokens: 0,
        outputTokens: 0,
        tokensUsed: 0
      });
      expect(events[0]?.estimatedCostUsd).toBeUndefined();
      expect(await store.getGuildCostAggregate(guildId)).toMatchObject({
        totalCost: 0,
        inputTokens: 0,
        outputTokens: 0,
        unknownCostEvents: 1
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test('reapplies the voice recovery migration only for a matching function', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const migration = readFileSync(
      new URL(
        '../../../../../supabase/migrations/20261127082110_recover_voice_quota_starts.sql',
        import.meta.url
      ),
      'utf8'
    );
    try {
      await client.query('BEGIN');
      await client.query('DROP FUNCTION public.recover_voice_quota_start(TEXT, INTEGER)');
      await client.query(migration);
      await client.query(migration);
      await client.query('ALTER FUNCTION public.recover_voice_quota_start(TEXT, INTEGER) STABLE');
      await expect(client.query(migration)).rejects.toThrow(
        'Incompatible definition of public.recover_voice_quota_start'
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test('reapplies the image recovery migration only for a matching function', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const migration = readFileSync(
      new URL(
        '../../../../../supabase/migrations/20261129035103_recover_unstarted_image_quota.sql',
        import.meta.url
      ),
      'utf8'
    );
    try {
      await client.query('BEGIN');
      await client.query(migration);
      await client.query('ALTER FUNCTION public.recover_unstarted_image_quota(TEXT) STABLE');
      await expect(client.query(migration)).rejects.toThrow(
        'Incompatible definition of public.recover_unstarted_image_quota'
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test('backfills the standard Flare split and leaves custom rates intact', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const migration = readFileSync(
      new URL(
        '../../../../../supabase/migrations/20261129173836_backfill_standard_flare_image_input_rates.sql',
        import.meta.url
      ),
      'utf8'
    );
    try {
      await client.query('BEGIN');
      await client.query(`
        UPDATE public.provider_pricing
        SET image_input_cost_per_1k = NULL,
            effective_to = DATE '2026-12-31',
            input_cost_per_1k = CASE WHEN model = 'gpt-image-2.5-flare' THEN 0.005 ELSE 0.011 END
        WHERE provider = 'openai' AND model IN ('gpt-image-2.5-flare', 'gpt-image-2.5-flare-2026-09-08')
      `);
      await client.query(migration);
      const result = await client.query(`
        SELECT model, image_input_cost_per_1k FROM public.provider_pricing
        WHERE provider = 'openai' AND model IN ('gpt-image-2.5-flare', 'gpt-image-2.5-flare-2026-09-08')
        ORDER BY model
      `);
      expect(result.rows).toEqual([
        { model: 'gpt-image-2.5-flare', image_input_cost_per_1k: '0.008000' },
        { model: 'gpt-image-2.5-flare-2026-09-08', image_input_cost_per_1k: null }
      ]);
      const receipt = await client.query(`
        SELECT applied_rate->>'effective_to' AS effective_to, applied_rate->'image_cost' AS image_cost
          FROM app_private.pricing_migration_receipts
         WHERE migration_name = '20261129173836_backfill_standard_flare_image_input_rates.sql'
      `);
      expect(receipt.rows).toEqual([{ effective_to: '2026-12-31', image_cost: null }]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test.each(['images', 'text_tokens', 'video_tokens', 'vision_tokens'] as const)(
    'releases an abandoned %s start after expiry and protects measured usage',
    async resource => {
      const pool = await openPool();
      const guildId = `quota-image-start-${randomUUID()}`;
      const userId = `user-${randomUUID()}`;
      const key = `draw-${randomUUID()}`;
      const directory = mkdtempSync(join(tmpdir(), 'silo-image-quota-start-'));
      const store = new AdminAdapter(pool);
      const journal = () =>
        new ProviderQuotaJournal(
          store,
          'fixture-app',
          () => store.getVoiceQuotaDatabaseId(),
          directory
        );
      try {
        await installFixture(pool, guildId, generousLimits);
        const request = {
          key,
          guildId,
          userId,
          resource,
          requested: 1,
          minimum: 1
        } as const;
        expect((await reserve(pool, request)).allowed).toBe(true);
        const original = journal();
        await original.prepare();
        original.beginStart(key);
        await store.markQuotaUsageAttempted(key, resource !== 'images');
        await pool.query(
          `UPDATE public.quota_usage_reservations
         SET created_at = NOW() - interval '2 hours', expires_at = NOW() - interval '1 hour'
         WHERE idempotency_key = $1`,
          [key]
        );
        await pool.query(
          'SELECT * FROM public.settle_expired_quota_reservations_scope($1, quota_local_date(), $2)',
          [guildId, resource]
        );
        await pool.query('SELECT * FROM public.reconcile_expired_quota_reservations()');
        const read = async (reservationKey: string) =>
          (
            await pool.query(
              `SELECT r.status, r.reason, r.attempted_at,
               ut.images_used + ut.text_tokens_used + ut.vision_tokens_used + ut.video_tokens_used AS user_usage,
               gdu.total_images + gdu.total_text_tokens + gdu.total_vision_tokens + gdu.total_video_tokens AS guild_usage
             FROM public.quota_usage_reservations r
             JOIN public.usage_tracking ut USING (guild_id, user_id, usage_date)
             JOIN public.guild_daily_usage gdu USING (guild_id, usage_date)
             WHERE r.idempotency_key = $1`,
              [reservationKey]
            )
          ).rows[0];
        expect((await read(key)).status).toBe('attempted');
        const restarted = journal();
        await restarted.flush();
        expect(await read(key)).toEqual({
          status: 'released',
          reason: resource === 'images' ? 'image_start_cancelled' : 'provider_start_cancelled',
          attempted_at: null,
          user_usage: 0,
          guild_usage: '0'
        });
        expect(await store.recoverUnstartedProviderQuota(key)).toBe(true);

        const measuredKey = `${key}:measured`;
        expect((await reserve(pool, { ...request, key: measuredKey })).allowed).toBe(true);
        await store.markQuotaUsageAttempted(measuredKey, resource !== 'images');
        await store.recordQuotaUsageActual(measuredKey, 1);
        expect(await store.recoverUnstartedProviderQuota(measuredKey)).toBe(false);
        expect((await read(measuredKey)).status).toBe('attempted');
        if (resource === 'images') {
          await pool.query(
            `UPDATE public.quota_usage_reservations SET settlement_version = NULL,
               created_at = NOW() - interval '2 hours', expires_at = NOW() - interval '1 hour'
             WHERE idempotency_key = $1`,
            [measuredKey]
          );
          await pool.query('SELECT * FROM public.reconcile_expired_quota_reservations()');
          expect((await read(measuredKey)).status).toBe('committed');
        }
        const voiceKey = `${key}:voice`;
        expect(
          (await reserve(pool, { ...request, key: voiceKey, resource: 'voice_minutes' })).allowed
        ).toBe(true);
        expect(await store.recoverUnstartedProviderQuota(voiceKey)).toBe(false);
        const authorized = `${key}:authorized`;
        expect(
          (await reserve(pool, { ...request, key: authorized, requested: 3, minimum: 3 })).allowed
        ).toBe(true);
        await restarted.prepare();
        restarted.beginStart(authorized);
        await store.markQuotaUsageAttempted(authorized, resource !== 'images');
        restarted.authorizeStart(authorized);
        restarted.finish(authorized);
        expect(await store.settleAuthorizedProviderQuota(authorized)).toBe('pending');
        await pool.query(
          `UPDATE public.quota_usage_reservations
           SET created_at = NOW() - interval '2 hours', expires_at = NOW() - interval '1 hour'
           WHERE idempotency_key = $1`,
          [authorized]
        );
        await journal().flush(Date.now() + 121 * 60_000);
        const recovered = await read(authorized);
        expect(recovered.status).toBe('attempted');
        const stored = openLocalQuotaJournal(
          join(
            directory,
            readdirSync(directory).find(file => file.endsWith('.sqlite'))!
          )
        );
        try {
          expect(stored.query('SELECT key FROM authorized_starts').all()).toEqual([]);
          expect(
            stored.query('SELECT key, reason FROM unresolved_authorized_starts').all()
          ).toEqual([
            {
              key: authorized,
              reason: resource === 'images' ? 'unverified_image' : 'unverified_provider'
            }
          ]);
        } finally {
          stored.close();
        }
        restarted.recordActual(authorized, 1);
        await journal().flush(Date.now() + 122 * 60_000);
        expect((await read(authorized)).status).toBe('committed');
        const exact = await pool.query(
          'SELECT actual_amount FROM public.quota_usage_reservations WHERE idempotency_key = $1',
          [authorized]
        );
        expect(exact.rows).toEqual([{ actual_amount: 1 }]);
      } finally {
        await cleanupFixtures(pool, [guildId]);
        await pool.end();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  test.each([
    ['accepts voice', 'voice_minutes', false, true],
    ['accepts images', 'images', false, true],
    ['accepts journaled text', 'text_tokens', true, true],
    ['refuses legacy text', 'text_tokens', false, false]
  ] as const)('abandoned quota release %s', async (_scenario, resource, journaled, eligible) => {
    const pool = await openPool();
    const guildId = randomUUID();
    const key = randomUUID();
    const measured = randomUUID();
    const release = async (target: string) =>
      (
        await pool.query('SELECT app_private.release_abandoned_quota_usage($1) AS released', [
          target
        ])
      ).rows[0]?.released;
    try {
      await installFixture(pool, guildId, generousLimits);
      for (const reservationKey of [key, measured]) {
        const admission = await reserve(pool, {
          key: reservationKey,
          guildId,
          userId: 'fixture',
          resource,
          requested: 3,
          minimum: 3
        });
        expect(admission.allowed).toBe(true);
        if (journaled) {
          await pool.query('SELECT public.mark_journaled_provider_quota_attempted($1)', [
            reservationKey
          ]);
        } else {
          await lifecycle(pool, 'mark_quota_usage_attempted', reservationKey);
        }
      }
      expect(await release(key)).toBe(false);
      await pool.query('SELECT public.record_quota_usage_actual($1, 2)', [measured]);
      await pool.query(
        `UPDATE public.quota_usage_reservations
         SET created_at = NOW() - interval '2 hours', expires_at = NOW() - interval '1 hour'
         WHERE idempotency_key = ANY($1::text[])`,
        [[key, measured]]
      );
      expect(await release(measured)).toBe(false);
      expect(await release(key)).toBe(eligible);
      expect(await release(key)).toBe(eligible);
      const { rows } = await pool.query(
        `SELECT r.status, r.reason, r.actual_amount, to_jsonb(d) -> ($2::text) AS guild_usage
         FROM public.quota_usage_reservations r JOIN public.guild_daily_usage d USING (guild_id, usage_date)
         WHERE r.idempotency_key = $1`,
        [key, `total_${resource}`]
      );
      expect(rows[0]).toMatchObject({
        status: eligible ? 'released' : 'attempted',
        reason: eligible ? 'confirmed_abandoned_unmeasured' : null,
        actual_amount: null,
        guild_usage: 0
      });
      const permissions = await pool.query(`
        SELECT rolname FROM pg_roles
        WHERE rolname IN ('anon', 'authenticated', 'authenticator', 'service_role')
          AND has_function_privilege(oid, 'app_private.release_abandoned_quota_usage(text)', 'EXECUTE')
      `);
      expect(permissions.rows).toEqual([]);
    } finally {
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
    }
  });

  test('replays guard migrations without weakening expiry or losing CHECK validation', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const guardFiles = [
      '20261125234019_settle_rejected_image_reservations.sql',
      '20261126202219_preserve_measured_voice_quota.sql',
      '20261129173812_require_image_rejection_evidence.sql'
    ];
    const snapshot = async () => ({
      checks: (
        await client.query(`
        SELECT conname, convalidated, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint WHERE conrelid = 'public.quota_usage_reservations'::regclass
        ORDER BY conname
      `)
      ).rows,
      expiry: (
        await client.query(`
        SELECT proname, prosrc FROM pg_proc WHERE oid IN (
          'public.reconcile_expired_quota_reservations(integer)'::regprocedure,
          'public.settle_expired_quota_reservations_scope(text,date,text,integer)'::regprocedure
        ) ORDER BY proname
      `)
      ).rows
    });
    try {
      await client.query('BEGIN');
      const before = await snapshot();
      for (const file of guardFiles) {
        await client.query(
          readFileSync(
            new URL(`../../../../../supabase/migrations/${file}`, import.meta.url),
            'utf8'
          )
        );
      }
      expect(await snapshot()).toEqual(before);
      expect(
        before.checks
          .filter(row => /rejection|attempt_shape|settlement_version/.test(row.conname))
          .every(row => row.convalidated)
      ).toBe(true);
      await client.query(`
        ALTER TABLE public.quota_usage_reservations
        ALTER COLUMN rejection_provider SET DEFAULT 'openai'
      `);
      const migration = readFileSync(
        new URL(`../../../../../supabase/migrations/${guardFiles[0]}`, import.meta.url),
        'utf8'
      );
      await expect(client.query(migration)).rejects.toThrow(
        'Incompatible image rejection evidence columns'
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test('reason rollback distinguishes rewritten reservations from existing legacy reasons', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const prior = 'provider_model_not_found';
    const legacy = 'legacy_provider_model_not_found';
    const changedKey = randomUUID();
    const unchangedKey = randomUUID();
    try {
      await client.query('BEGIN');
      await client.query(
        'ALTER TABLE quota_usage_reservations DROP CONSTRAINT quota_rejection_reason_requires_evidence'
      );
      const connection = client as unknown as Pool;
      const guildId = randomUUID();
      await installFixture(connection, guildId, generousLimits);
      for (const [key, reason] of [
        [changedKey, prior],
        [unchangedKey, legacy]
      ] as const) {
        await reserve(connection, {
          key,
          guildId,
          userId: key,
          resource: 'images',
          requested: 1,
          minimum: 1
        });
        await lifecycle(connection, 'release_quota_usage', key, reason);
      }
      const guard = '20261129173812_require_image_rejection_evidence.sql';
      const validation = '20261129180106_validate_image_rejection_evidence.sql';
      const runMigration = (file: string) =>
        client.query(
          readFileSync(
            new URL('../../../../../supabase/migrations/' + file, import.meta.url),
            'utf8'
          )
        );
      await client.query('SAVEPOINT drifted_receipts');
      const another = randomUUID();
      await reserve(connection, {
        key: another,
        guildId,
        userId: another,
        resource: 'images',
        requested: 1,
        minimum: 1
      });
      await lifecycle(connection, 'release_quota_usage', another, prior);
      await client.query(`
        ALTER TABLE app_private.image_rejection_reason_rewrite_receipts
        ADD UNIQUE (reservation_created_at)
      `);
      await runMigration(guard);
      await expect(runMigration(validation)).rejects.toMatchObject({ code: '23505' });
      await client.query('ROLLBACK TO SAVEPOINT drifted_receipts');
      await runMigration(guard);
      await runMigration(validation);
      await runMigration(validation);
      const receipts = await client.query(
        'SELECT idempotency_key FROM app_private.image_rejection_reason_rewrite_receipts WHERE idempotency_key IN ($1, $2)',
        [changedKey, unchangedKey]
      );
      expect(receipts.rows).toEqual([{ idempotency_key: changedKey }]);
      expect(await lifecycle(connection, 'release_quota_usage', changedKey, prior)).toMatchObject({
        status: 'released',
        idempotent: true
      });
      await client.query('SAVEPOINT unrelated_legacy_reason');
      await expect(
        lifecycle(connection, 'release_quota_usage', unchangedKey, prior)
      ).rejects.toMatchObject({ code: '22023' });
      await client.query('ROLLBACK TO SAVEPOINT unrelated_legacy_reason');
      await client.query(`
        ALTER TABLE quota_usage_reservations DROP CONSTRAINT quota_rejection_reason_requires_evidence;
        UPDATE quota_usage_reservations AS reservation
        SET reason = 'provider_model_not_found'
        FROM app_private.image_rejection_reason_rewrite_receipts AS receipt
        WHERE reservation.idempotency_key = receipt.idempotency_key
          AND reservation.created_at = receipt.reservation_created_at
          AND reservation.rejection_request_id IS NULL
          AND reservation.reason = 'legacy_provider_model_not_found';
      `);
      for (const [key, reason] of [
        [changedKey, prior],
        [unchangedKey, legacy]
      ] as const) {
        expect(await lifecycle(connection, 'release_quota_usage', key, reason)).toMatchObject({
          status: 'released',
          idempotent: true
        });
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  // The disposable CI database runs this fixture with a cluster administrator.
  test.skipIf(process.env.RUN_QUOTA_ADMIN_FIXTURES !== 'true')(
    'an authorized backend role can read the singleton identity without granting API access',
    async () => {
      const pool = await openPool();
      const client = await pool.connect();
      const migration = readFileSync(
        new URL(
          '../../../../../supabase/migrations/20261129192000_allow_backend_quota_identity_read.sql',
          import.meta.url
        ),
        'utf8'
      );
      try {
        await client.query('BEGIN');
        const connection = client as unknown as Pool;
        const guildId = `backend-quota-${randomUUID()}`;
        const key = randomUUID();
        const otherGuild = randomUUID();
        const otherKey = randomUUID();
        const recoverKey = randomUUID();
        const rejectedImageKey = randomUUID();
        await installFixture(connection, guildId, generousLimits);
        await reserve(connection, {
          key,
          guildId,
          userId: `user-${randomUUID()}`,
          resource: 'text_tokens',
          requested: 1,
          minimum: 1
        });
        await reserve(connection, {
          key: recoverKey,
          guildId,
          userId: 'recovery-member',
          resource: 'text_tokens',
          requested: 1,
          minimum: 1
        });
        await reserve(connection, {
          key: rejectedImageKey,
          guildId,
          userId: 'recovery-member',
          resource: 'images',
          requested: 1,
          minimum: 1
        });
        await lifecycle(connection, 'mark_quota_usage_attempted', rejectedImageKey);
        await installFixture(connection, otherGuild, generousLimits);
        await reserve(connection, {
          key: otherKey,
          guildId: otherGuild,
          userId: 'other-member',
          resource: 'text_tokens',
          requested: 1,
          minimum: 1
        });
        await client.query("SELECT set_config('silo.fixture_guild', $1, TRUE)", [guildId]);
        const sql = 'SELECT database_id FROM public.voice_quota_database_identity WHERE singleton';
        const expected = (await client.query(sql)).rows;
        await client.query(`
        CREATE ROLE silo_quota_backend_fixture NOLOGIN;
        CREATE ROLE silo_quota_monitor_fixture NOLOGIN;
        GRANT pg_read_all_data TO silo_quota_monitor_fixture;
        GRANT USAGE ON SCHEMA public, app_private TO silo_quota_backend_fixture;
        GRANT SELECT, UPDATE ON public.quota_usage_reservations TO silo_quota_backend_fixture;
        GRANT EXECUTE ON FUNCTION app_private.has_legacy_image_release_receipt(text, timestamptz)
          TO silo_quota_backend_fixture;
        GRANT EXECUTE ON FUNCTION
          public.commit_quota_usage(text, integer),
          public.mark_quota_usage_attempted(text),
          public.release_quota_usage(text, text) TO silo_quota_backend_fixture;
        GRANT SELECT, UPDATE, INSERT ON public.guild_daily_usage, public.usage_tracking TO silo_quota_backend_fixture;
        CREATE POLICY fixture_reservation_scope ON public.quota_usage_reservations
          TO silo_quota_backend_fixture USING (guild_id = current_setting('silo.fixture_guild'));
        CREATE POLICY fixture_usage ON public.guild_daily_usage TO silo_quota_backend_fixture USING (TRUE);
        CREATE POLICY fixture_usage ON public.usage_tracking TO silo_quota_backend_fixture USING (TRUE);
      `);
        const scopeRepair = readFileSync(
          new URL(
            '../../../../../supabase/migrations/20261130125800_keep_quota_reservations_guild_scoped.sql',
            import.meta.url
          ),
          'utf8'
        );
        await client.query(migration);
        await client.query(scopeRepair);
        // Roll back the identity ACL and reapply it in the same transaction as the scope repair.
        await client.query(`
          REVOKE SELECT ON public.voice_quota_database_identity FROM silo_quota_backend_fixture;
          REVOKE EXECUTE ON FUNCTION public.recover_voice_quota_start(text, integer)
            FROM silo_quota_backend_fixture;
          DROP POLICY voice_quota_existing_backend_read ON public.voice_quota_database_identity;
          DROP TABLE app_private.voice_quota_acl_receipts;
        `);
        const voiceCapture = readFileSync(
          new URL(
            '../../../../../supabase/migrations/20261130170600_record_voice_quota_acl_roles.sql',
            import.meta.url
          ),
          'utf8'
        );
        const captureGrantors = readFileSync(
          new URL(
            '../../../../../supabase/migrations/20261130221000_record_voice_provider_quota_grantors.sql',
            import.meta.url
          ),
          'utf8'
        );
        await client.query("SET LOCAL silo.quota_acl_capture = 'voice-before'");
        await client.query(voiceCapture);
        await client.query(captureGrantors);
        await client.query(migration);
        await client.query(scopeRepair);
        await client.query("SET LOCAL silo.quota_acl_capture = 'voice-after'");
        await client.query(voiceCapture);
        await client.query(captureGrantors);
        expect(
          (
            await client.query(
              "SELECT privilege_name FROM app_private.voice_quota_acl_receipts WHERE role_name = 'silo_quota_backend_fixture' ORDER BY privilege_name"
            )
          ).rows
        ).toEqual([{ privilege_name: 'identity_select' }, { privilege_name: 'recovery_execute' }]);
        const providerRecoveryMigration = readFileSync(
          new URL(
            '../../../../../supabase/migrations/20261130123000_grant_backend_provider_quota_recovery.sql',
            import.meta.url
          ),
          'utf8'
        );
        const captureAcl = readFileSync(
          new URL(
            '../../../../../supabase/migrations/20261130160200_record_quota_acl_provenance.sql',
            import.meta.url
          ),
          'utf8'
        );
        await client.query("SET LOCAL silo.quota_acl_capture = 'provider-before'");
        await client.query(captureAcl);
        await client.query(captureGrantors);
        await client.query(providerRecoveryMigration);
        await client.query("SET LOCAL silo.quota_acl_capture = 'provider-after'");
        await client.query(captureAcl);
        await client.query(captureGrantors);
        await client.query(providerRecoveryMigration);
        expect(
          (
            await client.query(
              "SELECT COUNT(*)::int AS count FROM app_private.provider_quota_acl_receipts WHERE role_name = 'silo_quota_backend_fixture'"
            )
          ).rows
        ).toEqual([{ count: 3 }]);
        const grantors = await client.query(`
          SELECT grant_group, COUNT(*)::int AS count, BOOL_AND(grantor_name = current_user) AS exact_owner
          FROM app_private.voice_provider_quota_acl_grantors
          WHERE grantee_name = 'silo_quota_backend_fixture'
          GROUP BY grant_group ORDER BY grant_group
        `);
        expect(grantors.rows).toEqual([
          { grant_group: 'provider', count: 3, exact_owner: true },
          { grant_group: 'voice', count: 2, exact_owner: true }
        ]);
        const visibilityMigration = readFileSync(
          new URL(
            '../../../../../supabase/migrations/20261130145900_scope_quota_receipt_visibility.sql',
            import.meta.url
          ),
          'utf8'
        );
        await client.query(visibilityMigration);
        await client.query(visibilityMigration);
        const rejectionGrants = readFileSync(
          new URL(
            '../../../../../supabase/migrations/20261130160000_grant_backend_image_rejection_recovery.sql',
            import.meta.url
          ),
          'utf8'
        );
        const rejectionGrantors = readFileSync(
          new URL(
            '../../../../../supabase/migrations/20261130231100_record_image_rejection_grantors.sql',
            import.meta.url
          ),
          'utf8'
        );
        await client.query("SET LOCAL silo.quota_acl_capture = 'image-before'");
        await client.query(rejectionGrantors);
        await client.query(rejectionGrants);
        await client.query("SET LOCAL silo.quota_acl_capture = 'image-after'");
        await client.query(rejectionGrantors);
        await client.query(rejectionGrants);
        expect(
          (
            await client.query(`
          SELECT grantor_name = current_user AS exact_owner FROM app_private.voice_provider_quota_acl_grantors
          WHERE grantee_name = 'silo_quota_backend_fixture'
            AND grant_target = 'public.release_rejected_image_quota_usage(text,text,text,integer,text,text)'
        `)
          ).rows
        ).toEqual([{ exact_owner: true }]);
        expect(
          (
            await client.query(
              `SELECT role_name::text FROM app_private.provider_quota_acl_receipts
             WHERE role_name = 'silo_quota_backend_fixture'
               AND routine_id = 'public.release_rejected_image_quota_usage(text,text,text,integer,text,text)'::regprocedure`
            )
          ).rows
        ).toEqual([{ role_name: 'silo_quota_backend_fixture' }]);
        const receiptRows = await client.query<{ idempotency_key: string; created_at: string }>(
          `INSERT INTO app_private.image_rejection_reason_rewrite_receipts
           SELECT idempotency_key, created_at FROM public.quota_usage_reservations
           WHERE idempotency_key = ANY($1)
           RETURNING idempotency_key, reservation_created_at::text AS created_at`,
          [[key, otherKey]]
        );
        await client.query('SET LOCAL ROLE silo_quota_backend_fixture');
        expect(
          (
            await client.query(
              "SELECT status FROM public.release_rejected_image_quota_usage($1,$2,$3,404,'model_not_found','request_fixture')",
              [rejectedImageKey, guildId, 'recovery-member']
            )
          ).rows
        ).toEqual([{ status: 'released' }]);

        for (const receipt of receiptRows.rows) {
          const visible = await client.query(
            'SELECT app_private.has_legacy_image_release_receipt($1, $2) AS visible',
            [receipt.idempotency_key, receipt.created_at]
          );
          expect(visible.rows).toEqual([{ visible: receipt.idempotency_key === key }]);
        }
        const scopedStore = new AdminAdapter(connection);
        expect(await scopedStore.settleAuthorizedProviderQuota(otherKey)).toBe('pending');
        expect((await client.query(sql)).rows).toEqual(expected);
        expect(
          (
            await client.query(
              'SELECT status FROM public.quota_usage_reservations WHERE idempotency_key = $1',
              [key]
            )
          ).rows
        ).toEqual([{ status: 'reserved' }]);
        expect(
          (
            await client.query(
              'SELECT idempotency_key FROM public.quota_usage_reservations WHERE idempotency_key = ANY($1)',
              [[key, otherKey]]
            )
          ).rows
        ).toEqual([{ idempotency_key: key }]);
        expect(
          (
            await client.query(
              'SELECT status FROM public.mark_journaled_provider_quota_attempted($1)',
              [key]
            )
          ).rows
        ).toEqual([{ status: 'attempted' }]);
        expect(
          (
            await client.query('SELECT public.recover_unstarted_provider_quota($1) AS recovered', [
              recoverKey
            ])
          ).rows
        ).toEqual([{ recovered: true }]);
        const recoverSql = 'SELECT public.recover_unstarted_provider_quota($1) AS recovered';
        expect((await client.query(recoverSql, [randomUUID()])).rows).toEqual([
          { recovered: false }
        ]);
        expect((await client.query(recoverSql, [otherKey])).rows).toEqual([{ recovered: false }]);
        expect(
          (await client.query('SELECT status FROM public.commit_quota_usage($1, 1)', [key])).rows
        ).toEqual([{ status: 'committed' }]);
        const recovery = await client.query(`
        SELECT has_function_privilege(current_user,
          'public.recover_voice_quota_start(text, integer)', 'EXECUTE') AS allowed
      `);
        expect(recovery.rows).toEqual([{ allowed: true }]);
        await client.query('RESET ROLE');
        expect(
          (
            await client.query(`
        SELECT privilege_name FROM app_private.voice_quota_acl_receipts
        WHERE role_id = 'silo_quota_backend_fixture'::regrole
        ORDER BY privilege_name
      `)
          ).rows
        ).toEqual([{ privilege_name: 'identity_select' }, { privilege_name: 'recovery_execute' }]);
        await client.query('SET LOCAL ROLE silo_quota_monitor_fixture');
        expect((await client.query(sql)).rows).toEqual([]);
        expect(
          (
            await client.query(
              'SELECT status FROM public.quota_usage_reservations WHERE idempotency_key = $1',
              [key]
            )
          ).rows
        ).toEqual([]);
        await client.query('RESET ROLE');
        const api = await client.query(
          `SELECT has_table_privilege('anon', 'public.voice_quota_database_identity', 'SELECT') AS can_read,
          has_function_privilege('anon', 'public.recover_unstarted_provider_quota(text)', 'EXECUTE') AS can_recover`
        );
        expect(api.rows).toEqual([{ can_read: false, can_recover: false }]);
        await client.query(`
        CREATE ROLE silo_quota_backend_late_fixture NOLOGIN INHERIT;
        GRANT silo_quota_backend_fixture TO silo_quota_backend_late_fixture;
        SET LOCAL ROLE silo_quota_backend_late_fixture;
      `);
        expect((await client.query(sql)).rows).toEqual(expected);
        expect(
          (
            await client.query(`
        SELECT has_function_privilege(current_user,
          'public.recover_voice_quota_start(text, integer)', 'EXECUTE') AS allowed
      `)
          ).rows
        ).toEqual([{ allowed: true }]);
        await client.query('RESET ROLE');

        const authenticator = await client.query(
          "SELECT 1 FROM pg_roles WHERE rolname = 'authenticator'"
        );
        if (authenticator.rowCount === 0) await client.query('CREATE ROLE authenticator NOLOGIN');
        await client.query(
          'GRANT SELECT (database_id) ON public.voice_quota_database_identity TO authenticator'
        );
        await client.query('SAVEPOINT pre_existing_acl');
        await expect(client.query(migration)).rejects.toThrow(
          'Unexpected API access to the quota journal identity'
        );
        await client.query('ROLLBACK TO SAVEPOINT pre_existing_acl');
        expect(
          (
            await client.query(`
        SELECT has_column_privilege('authenticator',
          'public.voice_quota_database_identity', 'database_id', 'SELECT') AS preserved
      `)
          ).rows
        ).toEqual([{ preserved: true }]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
        await pool.end();
      }
    }
  );

  test('replays successful image usage exactly once after expiry', async () => {
    const pool = await openPool();
    const guildId = `quota-image-replay-${randomUUID()}`;
    const userId = `user-${randomUUID()}`;
    const key = `draw-${randomUUID()}`;
    const directory = mkdtempSync(join(tmpdir(), 'silo-image-quota-replay-'));
    const store = new AdminAdapter(pool);
    const journal = () =>
      new ProviderQuotaJournal(
        store,
        'fixture-app',
        () => store.getVoiceQuotaDatabaseId(),
        directory
      );
    try {
      await installFixture(pool, guildId, generousLimits);
      const reservation = await reserve(pool, {
        key,
        guildId,
        userId,
        resource: 'images',
        requested: 3,
        minimum: 3
      });
      expect(reservation.allowed).toBe(true);
      const original = journal();
      await original.prepare();
      await lifecycle(pool, 'mark_quota_usage_attempted', key);
      original.recordActual(key, 2);

      await pool.query(
        `UPDATE public.quota_usage_reservations
         SET created_at = NOW() - interval '2 hours', expires_at = NOW() - interval '1 hour'
         WHERE idempotency_key = $1`,
        [key]
      );
      await pool.query('SELECT * FROM public.reconcile_expired_quota_reservations()');
      const pending = await pool.query(
        'SELECT status, reported_actual_amount FROM public.quota_usage_reservations WHERE idempotency_key = $1',
        [key]
      );
      expect(pending.rows[0]).toEqual({ status: 'attempted', reported_actual_amount: null });

      const restarted = journal();
      await restarted.flush();
      restarted.recordActual(key, 2);
      await restarted.flush();
      const result = await pool.query(
        `SELECT r.status, r.actual_amount, ut.images_used, ut.image_requests, gdu.total_images
           FROM public.quota_usage_reservations r
           JOIN public.usage_tracking ut USING (guild_id, user_id, usage_date)
           JOIN public.guild_daily_usage gdu USING (guild_id, usage_date)
           WHERE r.idempotency_key = $1`,
        [key]
      );
      expect(result.rows[0]).toEqual({
        status: 'committed',
        actual_amount: 2,
        images_used: 2,
        image_requests: 1,
        total_images: 2
      });
    } finally {
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test('settles structured image model rejection once without user or guild usage', async () => {
    const pool = await openPool();
    const guildId = `quota-rejected-${randomUUID()}`;
    const userId = `user-${randomUUID()}`;
    const key = `draw-${randomUUID()}`;
    const rejected = () =>
      pool.query<LifecycleRow>(
        `SELECT * FROM public.release_rejected_image_quota_usage($1, $2, $3, $4, $5, $6)`,
        [key, guildId, userId, 400, 'model_not_found', 'req_synthetic_1']
      );
    try {
      await installFixture(pool, guildId, generousLimits);
      expect(
        (
          await reserve(pool, {
            key,
            guildId,
            userId,
            resource: 'images',
            requested: 1,
            minimum: 1
          })
        ).allowed
      ).toBe(true);
      await lifecycle(pool, 'mark_quota_usage_attempted', key);
      await expect(
        pool.query(
          `SELECT * FROM public.release_rejected_image_quota_usage($1, $2, $3, 400, 'model_not_found', 'req_synthetic_1')`,
          [key, guildId, 'other-user']
        )
      ).rejects.toThrow('not found for scope');
      await expect(
        pool.query(
          `UPDATE public.quota_usage_reservations
           SET status = 'released', reason = 'provider_model_not_found', finalized_at = NOW()
           WHERE idempotency_key = $1`,
          [key]
        )
      ).rejects.toThrow('quota_rejection_reason_requires_evidence');
      await pool.query(
        `UPDATE public.quota_usage_reservations
         SET created_at = NOW() - interval '2 hours', expires_at = NOW() - interval '1 hour'
         WHERE idempotency_key = $1`,
        [key]
      );
      const expiry = await pool.query(
        `SELECT * FROM public.settle_expired_quota_reservations_scope($1, quota_local_date(), 'images')`,
        [guildId]
      );
      expect(expiry.rows[0]).toMatchObject({ processed: 0, committed: 0, released: 0 });
      await pool.query('SELECT * FROM public.reconcile_expired_quota_reservations()');
      const held = await pool.query(
        'SELECT status FROM public.quota_usage_reservations WHERE idempotency_key=$1',
        [key]
      );
      expect(held.rows[0]?.status).toBe('attempted');
      const [first, second] = await Promise.all([rejected(), rejected()]);
      expect([first.rows[0]?.idempotent, second.rows[0]?.idempotent].sort()).toEqual([false, true]);
      expect(first.rows[0]?.status).toBe('released');
      await expect(lifecycle(pool, 'commit_quota_usage', key, 1)).rejects.toThrow();
      const legacy = `${key}:legacy`;
      await reserve(pool, {
        key: legacy,
        guildId,
        userId,
        resource: 'images',
        requested: 1,
        minimum: 1
      });
      await expect(
        pool.query('SELECT * FROM public.release_quota_usage($1, $2)', [
          legacy,
          'provider_model_not_found'
        ])
      ).rejects.toThrow('quota_rejection_reason_requires_evidence');
      await pool.query('SELECT * FROM public.release_quota_usage($1, $2)', [
        legacy,
        'legacy_provider_model_not_found'
      ]);
      const imageMigration = readFileSync(
        new URL(
          '../../../../../supabase/migrations/20261125234019_settle_rejected_image_reservations.sql',
          import.meta.url
        ),
        'utf8'
      );
      await pool.query(imageMigration);
      await pool.query(
        readFileSync(
          new URL(
            '../../../../../supabase/migrations/20261130145800_preserve_quota_recovery_lock_order.sql',
            import.meta.url
          ),
          'utf8'
        )
      );
      const legacyRow = await pool.query(
        'SELECT attempted_at, reason, rejection_request_id FROM public.quota_usage_reservations WHERE idempotency_key=$1',
        [legacy]
      );
      expect(legacyRow.rows[0]).toEqual({
        attempted_at: null,
        reason: 'legacy_provider_model_not_found',
        rejection_request_id: null
      });
      expect((await rejected()).rows[0]?.idempotent).toBe(true);
      const rows = await pool.query<{
        status: string;
        reason: string;
        images_used: number;
        total_images: number;
      }>(
        `SELECT r.status, r.reason, ut.images_used, gdu.total_images
          FROM public.quota_usage_reservations r
          JOIN public.usage_tracking ut USING (guild_id, user_id, usage_date)
          JOIN public.guild_daily_usage gdu USING (guild_id, usage_date)
          WHERE r.idempotency_key = $1`,
        [key]
      );
      expect(rows.rows[0]).toMatchObject({
        status: 'released',
        reason: 'provider_model_not_found',
        images_used: 0,
        total_images: 0
      });
    } finally {
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
    }
  }, 30_000);

  test('confirms an unreported admission after its transaction becomes visible', async () => {
    const pool = await openPool();
    const admitting = await pool.connect();
    const recovery = await pool.connect();
    const guildId = randomUUID();
    const key = randomUUID();
    try {
      await installFixture(pool, guildId, generousLimits);
      await admitting.query('BEGIN');
      await reserve(admitting as unknown as Pool, {
        key,
        guildId,
        userId: 'member',
        resource: 'images',
        requested: 1,
        minimum: 1
      });
      const {
        rows: [backend]
      } = await recovery.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      if (!backend) throw new Error('Expected a PostgreSQL backend PID');
      const started = recovery.query(
        'SELECT public.release_unconfirmed_quota_admission($1) AS released',
        [key]
      );
      const deadline = Date.now() + 2000;
      let blocked = false;
      do {
        const { rows } = await admitting.query<{ blocked: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND NOT granted) AS blocked",
          [backend.pid]
        );
        blocked = rows[0]?.blocked === true;
        if (!blocked) await Bun.sleep(10);
      } while (!blocked && Date.now() < deadline);
      await admitting.query('COMMIT');
      expect((await started).rows).toEqual([{ released: true }]);
      expect(blocked).toBe(true);
      const state = await pool.query(
        'SELECT status, reason FROM public.quota_usage_reservations WHERE idempotency_key = $1',
        [key]
      );
      expect(state.rows).toEqual([{ status: 'released', reason: 'admission_reply_lost' }]);
    } finally {
      await admitting.query('ROLLBACK');
      admitting.release();
      recovery.release();
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
    }
  });

  test('cancels only an unpaid attempt and upgrades reconciliation of a measured purged day', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const connection = client as unknown as Pool;
    const guildId = randomUUID();
    const cancelled = randomUUID();
    const measured = randomUUID();
    try {
      await client.query('BEGIN');
      await installFixture(connection, guildId, generousLimits);
      for (const key of [cancelled, measured]) {
        await reserve(connection, {
          key,
          guildId,
          userId: 'member',
          resource: 'images',
          requested: 1,
          minimum: 1
        });
        await lifecycle(connection, 'mark_quota_usage_attempted', key);
      }
      await new AdminAdapter(connection).cancelUndispatchedQuotaUsage(cancelled);
      await client.query('SELECT public.record_quota_usage_actual($1, 1)', [measured]);
      await expect(
        new AdminAdapter(connection).cancelUndispatchedQuotaUsage(measured)
      ).rejects.toThrow();
      await client.query(
        "UPDATE public.quota_usage_reservations SET created_at = NOW() - INTERVAL '4 hours', expires_at = NOW() - INTERVAL '1 hour' WHERE idempotency_key = $1",
        [measured]
      );
      await client.query('DELETE FROM public.guild_daily_usage WHERE guild_id = $1', [guildId]);
      const guardMigration = readFileSync(
        new URL(
          '../../../../../supabase/migrations/20261129164803_guard_journaled_provider_quota_attempts.sql',
          import.meta.url
        ),
        'utf8'
      );
      const recoveryMigration = readFileSync(
        new URL(
          '../../../../../supabase/migrations/20261129235900_confirm_quota_recovery.sql',
          import.meta.url
        ),
        'utf8'
      );
      await client.query(guardMigration);
      const reconcile = 'SELECT * FROM public.reconcile_expired_quota_reservations(1)';
      expect((await client.query(reconcile)).rows).toEqual([
        { processed: 0, committed: 0, released: 0, failed: 0 }
      ]);
      await client.query(recoveryMigration);
      expect((await client.query(reconcile)).rows).toEqual([
        { processed: 1, committed: 1, released: 0, failed: 0 }
      ]);
      expect(
        (
          await client.query(
            'SELECT status FROM public.quota_usage_reservations WHERE idempotency_key = $1',
            [measured]
          )
        ).rows
      ).toEqual([{ status: 'committed' }]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test('the documented measured-only downgrade restores the guild-first predecessor', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const connection = client as unknown as Pool;
    const guildId = randomUUID();
    const key = randomUUID();
    const source = (filename: string) =>
      readFileSync(
        new URL('../../../../../supabase/migrations/' + filename, import.meta.url),
        'utf8'
      );
    try {
      await client.query('BEGIN');
      await installFixture(connection, guildId, generousLimits);
      await reserve(connection, {
        key,
        guildId,
        userId: 'fixture',
        resource: 'voice_minutes',
        requested: 3,
        minimum: 3
      });
      await lifecycle(connection, 'mark_quota_usage_attempted', key);
      const recover = 'SELECT public.recover_voice_quota_start($1, 3) AS recovered';
      expect((await client.query(recover, [key])).rows).toEqual([{ recovered: false }]);
      const original = source('20261127082110_recover_voice_quota_starts.sql');
      const body = original.match(
        /\$recover_voice_quota_start\$[\s\S]*?\$recover_voice_quota_start\$/
      )?.[0];
      if (!body) throw new Error('Missing historical voice recovery body');
      await client.query(`CREATE OR REPLACE FUNCTION public.recover_voice_quota_start(p_key text, p_fallback integer)
        RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS ${body};`);
      await client.query(source('20261130145800_preserve_quota_recovery_lock_order.sql'));
      const definition = (
        await client.query(`SELECT pg_get_functiondef(
        'public.recover_voice_quota_start(text,integer)'::regprocedure) AS definition`)
      ).rows[0].definition;
      expect(definition.indexOf('INSERT INTO public.guild_daily_usage')).toBeGreaterThanOrEqual(0);
      expect(definition.indexOf('INSERT INTO public.guild_daily_usage')).toBeLessThan(
        definition.indexOf('SELECT r.* INTO v_reservation')
      );
      expect((await client.query(recover, [key])).rows).toEqual([{ recovered: true }]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test.each(['guild row', 'guild insert', 'reservation row', 'paged reservation row'])(
    'reconciliation skips a locked %s without using its processing budget',
    async heldRow => {
      const pool = await openPool();
      const locker = await pool.connect();
      const sweeper = await pool.connect();
      const olderGuild = randomUUID();
      const newerGuild = randomUUID();
      const keys = [randomUUID(), randomUUID()];
      const blockedMeasurement = heldRow.includes('reservation');
      try {
        for (const [index, guildId] of [olderGuild, newerGuild].entries()) {
          await installFixture(pool, guildId, generousLimits);
          const measured = index === 0 && blockedMeasurement;
          await reserve(pool, {
            guildId,
            key: keys[index]!,
            userId: 'member',
            resource: measured ? 'text_tokens' : 'images',
            requested: measured ? 3 : 1,
            minimum: measured ? 3 : 1
          });
          if (measured) await lifecycle(pool, 'mark_quota_usage_attempted', keys[index]!);
          await pool.query(
            `
          UPDATE public.quota_usage_reservations
          SET created_at = NOW() - INTERVAL '4 hours',
              expires_at = NOW() - make_interval(hours => $2)
          WHERE idempotency_key = $1
        `,
            [keys[index], 2 - index]
          );
        }
        if (heldRow === 'guild insert') {
          await pool.query('DELETE FROM public.guild_daily_usage WHERE guild_id = $1', [
            olderGuild
          ]);
        }
        await locker.query('BEGIN');
        if (heldRow === 'guild insert') {
          await locker.query(
            `INSERT INTO public.guild_daily_usage (guild_id, usage_date)
             SELECT guild_id, usage_date FROM public.quota_usage_reservations
             WHERE idempotency_key = $1`,
            [keys[0]]
          );
        } else if (heldRow === 'guild row') {
          await locker.query(
            'SELECT 1 FROM public.guild_daily_usage WHERE guild_id = $1 FOR UPDATE',
            [olderGuild]
          );
        } else {
          await locker.query('SELECT public.record_quota_usage_actual($1, 1)', [keys[0]]);
        }
        const query = {
          text:
            heldRow === 'paged reservation row'
              ? 'SELECT * FROM public.reconcile_expired_quota_reservation_page(1, NULL, NULL, NULL)'
              : 'SELECT * FROM public.reconcile_expired_quota_reservations(1)',
          query_timeout: 2_000
        };
        await sweeper.query('BEGIN');
        const outcome = await sweeper.query(query);
        expect(outcome.rows[0]).toMatchObject({
          processed: 1,
          committed: 0,
          released: 1,
          failed: 0
        });
        if (blockedMeasurement) {
          // The sweeper is still open. A skipped reservation must release its guild lock.
          const skipped = await pool.query(
            'SELECT 1 FROM public.guild_daily_usage WHERE guild_id = $1 FOR UPDATE NOWAIT',
            [olderGuild]
          );
          expect(skipped.rowCount).toBe(1);
        }
        await sweeper.query('COMMIT');
        const rows = await pool.query(
          'SELECT status FROM public.quota_usage_reservations WHERE idempotency_key = ANY($1) ORDER BY expires_at',
          [keys]
        );
        expect(rows.rows).toEqual([
          { status: blockedMeasurement ? 'attempted' : 'reserved' },
          { status: 'released' }
        ]);
        if (blockedMeasurement) {
          await locker.query('COMMIT');
          expect((await pool.query(query)).rows[0]).toMatchObject({ committed: 1, failed: 0 });
          expect(
            (
              await pool.query(
                'SELECT actual_amount FROM public.quota_usage_reservations WHERE idempotency_key = $1',
                [keys[0]]
              )
            ).rows
          ).toEqual([{ actual_amount: 1 }]);
        }
      } finally {
        await sweeper.query('ROLLBACK');
        await locker.query('ROLLBACK');
        sweeper.release();
        locker.release();
        await cleanupFixtures(pool, [olderGuild, newerGuild]);
        await pool.end();
      }
    }
  );

  test('guild-scoped expiry selects the guild index past an unrelated unmeasured backlog', async () => {
    const pool = await openPool();
    const client = await pool.connect();
    const guildId = randomUUID();
    try {
      await client.query('BEGIN');
      await client.query(
        `
        INSERT INTO public.quota_usage_reservations
          (idempotency_key, guild_id, user_id, usage_date, role_tier, resource, requested_amount,
           minimum_amount, reserved_amount, allowed, status, attempted_at, created_at, expires_at)
        SELECT $1 || ':backlog:' || item, $1 || ':outside', 'fixture-user', CURRENT_DATE,
          'member', CASE WHEN item % 2 = 0 THEN 'images' ELSE 'voice_minutes' END,
          1, 1, 1, true, 'attempted', NOW() - interval '2 hours', NOW() - interval '3 hours',
          NOW() - interval '1 hour'
        FROM generate_series(1, 12000) item
        UNION ALL
        SELECT $1 || ':inside', $1, 'fixture-user', CURRENT_DATE, 'member', 'text_tokens',
          1, 1, 1, true, 'reserved', NULL, NOW() - interval '3 hours', NOW() - interval '1 hour'
      `,
        [guildId]
      );
      await client.query('ANALYZE public.quota_usage_reservations');
      const result = await client.query(
        `
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
        SELECT r.idempotency_key, r.guild_id, r.usage_date, r.expires_at
        FROM public.quota_usage_reservations r
        WHERE r.status IN ('reserved', 'attempted') AND r.expires_at <= NOW()
          AND ($1::text IS NULL OR r.guild_id = $1)
          AND (r.status = 'reserved' OR r.resource <> 'images' OR r.reported_actual_amount IS NOT NULL)
          AND (r.status = 'reserved' OR (r.resource <> 'voice_minutes' AND NOT r.journaled_provider_start)
               OR r.reported_actual_amount IS NOT NULL)
        ORDER BY r.expires_at, r.idempotency_key LIMIT 100
      `,
        [guildId]
      );
      const plan = result.rows[0]['QUERY PLAN'][0].Plan;
      expect(plan['Actual Rows']).toBe(1);
      expect(JSON.stringify(plan)).toContain('quota_usage_reservations_guild_expiry_idx');
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });

  test('settlement and the sweep lock the guild before recreating its user aggregate', async () => {
    const pool = await openPool();
    const sweeper = await pool.connect();
    const direct = await pool.connect();
    const guildId = randomUUID();
    const key = randomUUID();
    const userId = 'retained-member';
    let settled: Promise<unknown> | undefined;
    try {
      await installFixture(pool, guildId, generousLimits);
      await reserve(pool, {
        guildId,
        key,
        userId,
        resource: 'text_tokens',
        requested: 5,
        minimum: 5
      });
      await lifecycle(pool, 'mark_quota_usage_attempted', key);
      await pool.query(
        `UPDATE public.quota_usage_reservations
          SET created_at = NOW() - INTERVAL '2 hours',
              expires_at = NOW() - INTERVAL '1 hour',
              reported_actual_amount = 2
          WHERE idempotency_key = $1`,
        [key]
      );
      await pool.query('DELETE FROM public.usage_tracking WHERE guild_id = $1', [guildId]);
      const pids = await Promise.all([
        sweeper.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
        direct.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      ]);
      const sweepPid = pids[0].rows[0]!.pid;
      const directPid = pids[1].rows[0]!.pid;
      await sweeper.query('BEGIN');
      await sweeper.query("SET LOCAL lock_timeout = '250ms'");
      await sweeper.query('SELECT 1 FROM public.guild_daily_usage WHERE guild_id = $1 FOR UPDATE', [
        guildId
      ]);
      const outcome = direct.query('SELECT status FROM public.commit_quota_usage($1, 2)', [key]);
      settled = outcome.catch(() => {});
      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        const blocked = await pool.query<{ blocked: boolean }>(
          'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked',
          [sweepPid, directPid]
        );
        waiting = Boolean(blocked.rows[0]?.blocked);
        if (!waiting) await Bun.sleep(5);
      }
      expect(waiting).toBe(true);
      const sweep = await sweeper.query(
        'SELECT * FROM public.reconcile_expired_quota_reservations(1)'
      );
      expect(sweep.rows).toEqual([{ processed: 1, committed: 1, released: 0, failed: 0 }]);
      await sweeper.query('COMMIT');
      expect((await outcome).rows).toEqual([{ status: 'committed' }]);
    } finally {
      await sweeper.query('ROLLBACK');
      await settled;
      sweeper.release();
      direct.release();
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
    }
  });

  test.skipIf(process.env.RUN_QUOTA_ADMIN_FIXTURES !== 'true')(
    'both migration runners keep quota policies scoped when replaying only the identity ACL',
    async () => {
      const pool = await openPool();
      const identity = '20261129192000_allow_backend_quota_identity_read.sql';
      const repair = '20261130125800_keep_quota_reservations_guild_scoped.sql';
      const migrationScript = fileURLToPath(
        new URL('../../../../../scripts/migrate.sh', import.meta.url)
      );
      const scopeSql = readFileSync(
        new URL(`../../../../../supabase/migrations/${repair}`, import.meta.url),
        'utf8'
      );
      const tracked = async () =>
        (
          await pool.query(
            'SELECT to_jsonb(m) AS row FROM public.schema_migrations m WHERE filename = $1',
            [identity]
          )
        ).rows;
      const original = await tracked();
      const originalRepair = (
        await pool.query(
          'SELECT to_jsonb(m) AS row FROM public.schema_migrations m WHERE filename = $1',
          [repair]
        )
      ).rows;
      const adapter = new PostgresAdapter(localConnectionString(), {
        maxConnections: 2,
        ssl: false
      });
      try {
        expect(original).toHaveLength(1);
        expect(originalRepair).toHaveLength(1);
        for (const runner of ['shell', 'application']) {
          await pool.query('DELETE FROM public.schema_migrations WHERE filename = $1', [identity]);
          if (runner === 'shell') {
            execFileSync('/bin/bash', [migrationScript, '--target', 'local'], {
              env: {
                PATH: process.env.PATH,
                MIGRATE_ENV_FILE: '/dev/null',
                LOCAL_DB_URL: localConnectionString()
              },
              stdio: 'ignore',
              timeout: 20_000
            });
          } else {
            await adapter.connect();
            expect(adapter.getLastMigrationSummary()).toMatchObject({
              applied: 1,
              succeeded: true
            });
          }
          expect(await tracked()).toHaveLength(1);
          const policies = await pool.query(
            `SELECT policyname FROM pg_catalog.pg_policies
             WHERE schemaname = 'public' AND tablename = 'quota_usage_reservations'
               AND policyname IN ('quota_backend_read', 'quota_backend_update')`
          );
          expect(policies.rows).toEqual([]);
          expect(
            (
              await pool.query(
                'SELECT to_jsonb(m) AS row FROM public.schema_migrations m WHERE filename = $1',
                [repair]
              )
            ).rows
          ).toEqual(originalRepair);
        }
      } finally {
        await adapter.disconnect();
        await pool.query(scopeSql);
        await pool.query('DELETE FROM public.schema_migrations WHERE filename = $1', [identity]);
        await pool.query(
          'INSERT INTO public.schema_migrations SELECT * FROM jsonb_populate_recordset(NULL::public.schema_migrations, $1::jsonb)',
          [JSON.stringify(original.map(row => row.row))]
        );
        await pool.end();
      }
    }
  );

  test.skipIf(process.env.RUN_QUOTA_ADMIN_FIXTURES !== 'true')(
    'records only direct schema grants added by quota recovery',
    async () => {
      const pool = await openPool();
      const client = await pool.connect();
      const migration = (filename: string) =>
        readFileSync(
          new URL(`../../../../../supabase/migrations/${filename}`, import.meta.url),
          'utf8'
        );
      const capture = migration('20261130190000_record_quota_acl_grantors.sql');
      const {
        rows: [{ grantor }]
      } = await client.query('SELECT current_user::text AS grantor');
      try {
        await client.query('BEGIN');
        await client.query(`
          CREATE ROLE silo_acl_existing_fixture NOLOGIN;
          CREATE ROLE silo_acl_inherited_fixture NOLOGIN;
          CREATE ROLE silo_acl_delegate_fixture NOLOGIN;
          CREATE ROLE silo_acl_delegated_fixture NOLOGIN;
          GRANT USAGE ON SCHEMA app_private TO silo_acl_existing_fixture;
          GRANT silo_acl_existing_fixture TO silo_acl_inherited_fixture;
          GRANT USAGE ON SCHEMA app_private TO silo_acl_delegate_fixture WITH GRANT OPTION;
          GRANT EXECUTE ON FUNCTION public.release_quota_usage(text,text)
          TO silo_acl_existing_fixture, silo_acl_inherited_fixture, silo_acl_delegated_fixture;
          SET LOCAL ROLE silo_acl_delegate_fixture;
          GRANT USAGE ON SCHEMA app_private TO silo_acl_delegated_fixture;
          RESET ROLE;
        `);
        await client.query("SET LOCAL silo.quota_acl_capture = 'schema-before'");
        await client.query(capture);
        await client.query(migration('20261129235900_confirm_quota_recovery.sql'));
        await client.query("SET LOCAL silo.quota_acl_capture = 'schema-after'");
        await client.query(capture);
        expect(
          (
            await client.query(
              `SELECT role_name::text, grantor_name::text FROM app_private.quota_schema_usage_acl_receipts
                WHERE role_name IN ('silo_acl_existing_fixture', 'silo_acl_inherited_fixture', 'silo_acl_delegated_fixture')
                ORDER BY role_name`
            )
          ).rows
        ).toEqual([
          { role_name: 'silo_acl_delegated_fixture', grantor_name: grantor },
          { role_name: 'silo_acl_inherited_fixture', grantor_name: grantor }
        ]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
        await pool.end();
      }
    }
  );

  test.skipIf(process.env.RUN_QUOTA_ADMIN_FIXTURES !== 'true')(
    'records only the direct column grants added by the receipt visibility repair',
    async () => {
      const pool = await openPool();
      const client = await pool.connect();
      const migration = (filename: string) =>
        readFileSync(
          new URL(`../../../../../supabase/migrations/${filename}`, import.meta.url),
          'utf8'
        );
      const capture = migration('20261130190000_record_quota_acl_grantors.sql');
      const {
        rows: [{ grantor }]
      } = await client.query('SELECT current_user::text AS grantor');
      try {
        await client.query('BEGIN');
        await client.query(`
          CREATE ROLE silo_receipt_existing_fixture NOLOGIN;
          CREATE ROLE silo_receipt_new_fixture NOLOGIN;
          CREATE ROLE silo_receipt_delegate_fixture NOLOGIN;
          GRANT EXECUTE ON FUNCTION app_private.has_legacy_image_release_receipt(text,timestamptz)
          TO silo_receipt_existing_fixture, silo_receipt_new_fixture;
          GRANT SELECT (idempotency_key) ON app_private.image_rejection_reason_rewrite_receipts
          TO silo_receipt_existing_fixture;
          GRANT USAGE ON SCHEMA app_private TO silo_receipt_delegate_fixture;
          GRANT SELECT (idempotency_key) ON app_private.image_rejection_reason_rewrite_receipts
          TO silo_receipt_delegate_fixture WITH GRANT OPTION;
          SET LOCAL ROLE silo_receipt_delegate_fixture;
          GRANT SELECT (idempotency_key) ON app_private.image_rejection_reason_rewrite_receipts
          TO silo_receipt_new_fixture;
          RESET ROLE;
        `);
        await client.query("SET LOCAL silo.quota_acl_capture = 'receipt-before'");
        await client.query(capture);
        await client.query(migration('20261130145900_scope_quota_receipt_visibility.sql'));
        await client.query("SET LOCAL silo.quota_acl_capture = 'receipt-after'");
        await client.query(capture);
        const grants = await client.query(`
          SELECT role_name::text, column_name::text, grantor_name::text
          FROM app_private.image_receipt_acl_receipts
          WHERE role_name IN ('silo_receipt_existing_fixture', 'silo_receipt_new_fixture')
          ORDER BY role_name, column_name
        `);
        expect(grants.rows).toEqual([
          {
            role_name: 'silo_receipt_existing_fixture',
            column_name: 'reservation_created_at',
            grantor_name: grantor
          },
          {
            role_name: 'silo_receipt_new_fixture',
            column_name: 'idempotency_key',
            grantor_name: grantor
          },
          {
            role_name: 'silo_receipt_new_fixture',
            column_name: 'reservation_created_at',
            grantor_name: grantor
          }
        ]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
        await pool.end();
      }
    }
  );

  test.skipIf(process.env.RUN_QUOTA_ADMIN_FIXTURES !== 'true')(
    'keeps legacy receipt rows when upgrading to grantor-aware keys',
    async () => {
      const pool = await openPool();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`
          TRUNCATE app_private.quota_schema_usage_acl_receipts,
            app_private.image_receipt_acl_receipts;
          ALTER TABLE app_private.quota_schema_usage_acl_receipts
            DROP COLUMN grantor_id, DROP COLUMN grantor_name,
            ADD PRIMARY KEY (role_id, role_name);
          ALTER TABLE app_private.image_receipt_acl_receipts
            DROP COLUMN grantor_id, DROP COLUMN grantor_name,
            ADD PRIMARY KEY (role_id, role_name, column_name);
          INSERT INTO app_private.quota_schema_usage_acl_receipts VALUES (123, 'legacy_fixture');
          INSERT INTO app_private.image_receipt_acl_receipts
            VALUES (123, 'legacy_fixture', 'idempotency_key');
        `);
        await client.query(
          readFileSync(
            new URL(
              '../../../../../supabase/migrations/20261130190000_record_quota_acl_grantors.sql',
              import.meta.url
            ),
            'utf8'
          )
        );
        const rows = await client.query(`
          SELECT role_name::text, grantor_id, grantor_name::text
          FROM app_private.quota_schema_usage_acl_receipts
          UNION ALL
          SELECT role_name::text, grantor_id, grantor_name::text
          FROM app_private.image_receipt_acl_receipts
        `);
        expect(rows.rows).toEqual(
          Array.from({ length: 2 }, () => ({
            role_name: 'legacy_fixture',
            grantor_id: 0,
            grantor_name: null
          }))
        );
      } finally {
        await client.query('ROLLBACK');
        client.release();
        await pool.end();
      }
    }
  );

  test.skipIf(process.env.RUN_QUOTA_ADMIN_FIXTURES !== 'true')(
    'both runners replay the image rewrite with restored receipt columns in a different order',
    async () => {
      const pool = await openPool();
      const filename = '20261129180106_validate_image_rejection_evidence.sql';
      const script = fileURLToPath(new URL('../../../../../scripts/migrate.sh', import.meta.url));
      const connectionString = localConnectionString();
      const adapter = new PostgresAdapter(connectionString, { maxConnections: 2, ssl: false });
      const original = await pool.query(
        'SELECT to_jsonb(m) AS row FROM public.schema_migrations m WHERE filename = $1',
        [filename]
      );
      await pool.query(`
        ALTER TABLE app_private.image_rejection_reason_rewrite_receipts
          RENAME TO fixture_image_receipts_archive;
        CREATE TABLE app_private.image_rejection_reason_rewrite_receipts (
          reservation_created_at TIMESTAMPTZ NOT NULL,
          idempotency_key TEXT NOT NULL,
          PRIMARY KEY (idempotency_key, reservation_created_at)
        );
        INSERT INTO app_private.image_rejection_reason_rewrite_receipts
          (reservation_created_at, idempotency_key) VALUES (NOW(), 'fixture-existing-receipt');
      `);
      try {
        for (const runner of ['shell', 'application']) {
          await pool.query('DELETE FROM public.schema_migrations WHERE filename = $1', [filename]);
          if (runner === 'shell') {
            execFileSync('/bin/bash', [script, '--target', 'local'], {
              env: {
                PATH: process.env.PATH,
                MIGRATE_ENV_FILE: '/dev/null',
                LOCAL_DB_URL: connectionString
              },
              stdio: 'ignore',
              timeout: 20_000
            });
          } else {
            await adapter.connect();
            expect(adapter.getLastMigrationSummary()).toMatchObject({
              applied: 1,
              succeeded: true
            });
          }
          expect(
            (
              await pool.query(
                'SELECT idempotency_key FROM app_private.image_rejection_reason_rewrite_receipts'
              )
            ).rows
          ).toEqual([{ idempotency_key: 'fixture-existing-receipt' }]);
        }
      } finally {
        await adapter.disconnect();
        await pool.query(`
          DROP TABLE app_private.image_rejection_reason_rewrite_receipts;
          ALTER TABLE app_private.fixture_image_receipts_archive
            RENAME TO image_rejection_reason_rewrite_receipts;
        `);
        await pool.query('DELETE FROM public.schema_migrations WHERE filename = $1', [filename]);
        await pool.query(
          'INSERT INTO public.schema_migrations SELECT * FROM jsonb_populate_recordset(NULL::public.schema_migrations, $1::jsonb)',
          [JSON.stringify(original.rows.map(row => row.row))]
        );
        await pool.end();
      }
    }
  );

  test.skipIf(process.env.RUN_QUOTA_ADMIN_FIXTURES !== 'true')(
    'both migration runners reject historical quota replay with a tracked successor',
    async () => {
      const pool = await openPool();
      const pricingSeed = '20261129165058_seed_openai_flare_token_pricing.sql';
      const providerAcl = '20261130123000_grant_backend_provider_quota_recovery.sql';
      const filenames = [
        '027_atomic_quota_reservations.sql',
        '20261002232142_managed_guild_policies.sql',
        '20261127082110_recover_voice_quota_starts.sql',
        '20261129164803_guard_journaled_provider_quota_attempts.sql',
        '20261129235900_confirm_quota_recovery.sql',
        providerAcl,
        '20261130120000_preserve_quota_reservation_scope.sql',
        '20261130170500_page_quota_expiry_reconciliation.sql'
      ];
      const migrationScript = fileURLToPath(
        new URL('../../../../../scripts/migrate.sh', import.meta.url)
      );
      const original = await pool.query(
        'SELECT to_jsonb(m) AS row FROM public.schema_migrations m WHERE filename = ANY($1)',
        [[...filenames, pricingSeed]]
      );
      const routines = () =>
        pool.query(`
        SELECT pg_get_functiondef('public.recover_unstarted_provider_quota(text)'::regprocedure) AS recover,
          pg_get_functiondef('public.recover_voice_quota_start(text,integer)'::regprocedure) AS voice,
          pg_get_functiondef('public.mark_quota_usage_attempted(text)'::regprocedure) AS attempt,
          pg_get_functiondef('public.reconcile_expired_quota_reservations(integer)'::regprocedure) AS sweep,
          pg_get_functiondef('app_private.has_legacy_image_release_receipt(text,timestamptz)'::regprocedure) AS receipt,
          has_schema_privilege('service_role', 'app_private', 'USAGE') AS quota_schema_usage
      `);
      const before = (await routines()).rows;
      try {
        expect(original.rowCount).toBe(filenames.length + 1);
        expect(before[0]?.quota_schema_usage).toBe(true);
        for (const filename of filenames) {
          const pending = filename === providerAcl ? [pricingSeed, filename] : [filename];
          await pool.query('DELETE FROM public.schema_migrations WHERE filename = ANY($1)', [
            pending
          ]);
          const shell = Bun.spawn(['/bin/bash', migrationScript, '--target', 'local'], {
            env: {
              PATH: process.env.PATH,
              MIGRATE_ENV_FILE: '/dev/null',
              LOCAL_DB_URL: localConnectionString()
            },
            stdout: 'ignore',
            stderr: 'pipe'
          });
          const diagnostic = await new Response(shell.stderr).text();
          expect(await shell.exited).toBe(1);
          expect(diagnostic).toContain(`Cannot replay quota migration ${filename}`);
          const adapter = new PostgresAdapter(localConnectionString(), {
            maxConnections: 2,
            ssl: false
          });
          try {
            await expect(adapter.connect()).rejects.toThrow(
              `Cannot replay quota migration ${filename}`
            );
          } finally {
            await adapter.disconnect();
          }
          const written = await pool.query(
            'SELECT filename FROM public.schema_migrations WHERE filename = ANY($1)',
            [pending]
          );
          expect(written.rows).toEqual([]);
          expect((await routines()).rows).toEqual(before);
          await pool.query(
            'INSERT INTO public.schema_migrations SELECT * FROM jsonb_populate_recordset(NULL::public.schema_migrations, $1::jsonb) ON CONFLICT (filename) DO NOTHING',
            [JSON.stringify(original.rows.map(row => row.row))]
          );
        }
      } finally {
        await pool.query(
          'INSERT INTO public.schema_migrations SELECT * FROM jsonb_populate_recordset(NULL::public.schema_migrations, $1::jsonb) ON CONFLICT (filename) DO NOTHING',
          [JSON.stringify(original.rows.map(row => row.row))]
        );
        await pool.end();
      }
    },
    30_000
  );

  test.skipIf(process.env.RUN_QUOTA_ADMIN_FIXTURES !== 'true')(
    'both migration runners recognize a replay successor recorded only in Supabase ledgers',
    async () => {
      const pool = await openPool();
      const adapter = new PostgresAdapter(localConnectionString(), {
        maxConnections: 2,
        ssl: false
      });
      const predecessor = '20261127082110_recover_voice_quota_starts.sql';
      const successor = '20261130145800_preserve_quota_recovery_lock_order.sql';
      const tracked = [predecessor, successor];
      const rows = await pool.query(
        'SELECT to_jsonb(m) AS row FROM public.schema_migrations m WHERE filename = ANY($1)',
        [tracked]
      );
      const migrationScript = fileURLToPath(
        new URL('../../../../../scripts/migrate.sh', import.meta.url)
      );
      const routine = () =>
        pool.query(
          "SELECT pg_get_functiondef('public.recover_voice_quota_start(text,integer)'::regprocedure) AS definition"
        );
      const before = (await routine()).rows;
      let createdLedger = false;
      try {
        expect(rows.rowCount).toBe(2);
        await pool.query('CREATE SCHEMA IF NOT EXISTS supabase_migrations');
        await pool.query(
          'CREATE TABLE supabase_migrations.migrations (filename TEXT, version TEXT, name TEXT)'
        );
        createdLedger = true;
        await pool.query('DELETE FROM public.schema_migrations WHERE filename = ANY($1)', [
          tracked
        ]);
        for (const values of [
          [successor, null, null],
          [null, '20261130145800', null],
          [null, null, successor.slice(0, -'.sql'.length)]
        ]) {
          await pool.query('TRUNCATE supabase_migrations.migrations');
          await pool.query(
            'INSERT INTO supabase_migrations.migrations VALUES ($1, $2, $3)',
            values
          );
          const shell = Bun.spawn(['/bin/bash', migrationScript, '--target', 'local'], {
            env: {
              PATH: process.env.PATH,
              MIGRATE_ENV_FILE: '/dev/null',
              LOCAL_DB_URL: localConnectionString()
            },
            stdout: 'ignore',
            stderr: 'pipe'
          });
          const stderr = await new Response(shell.stderr).text();
          expect(await shell.exited).toBe(1);
          expect(stderr).toContain(`Cannot replay quota migration ${predecessor}`);
          await expect(adapter.connect()).rejects.toThrow(
            `Cannot replay quota migration ${predecessor}`
          );
          expect((await routine()).rows).toEqual(before);
        }
      } finally {
        await adapter.disconnect();
        if (createdLedger) await pool.query('DROP TABLE supabase_migrations.migrations');
        await pool.query(
          'INSERT INTO public.schema_migrations SELECT * FROM jsonb_populate_recordset(NULL::public.schema_migrations, $1::jsonb) ON CONFLICT (filename) DO NOTHING',
          [JSON.stringify(rows.rows.map(row => row.row))]
        );
        await pool.end();
      }
    }
  );

  test.each(['image', 'voice', 'attempt'] as const)(
    '%s recovery locks the guild/day before any downstream row',
    async kind => {
      const pool = await openPool();
      const locker = await pool.connect();
      const recovery = await pool.connect();
      const guildId = randomUUID();
      const key = randomUUID();
      const userId = 'recovery-member';
      let finished: Promise<unknown> | undefined;
      try {
        await installFixture(pool, guildId, generousLimits);
        await reserve(pool, {
          key,
          guildId,
          userId,
          resource: kind === 'voice' ? 'voice_minutes' : 'images',
          requested: 1,
          minimum: 1
        });
        if (kind !== 'attempt') await lifecycle(pool, 'mark_quota_usage_attempted', key);
        if (kind === 'voice')
          await pool.query('SELECT public.record_quota_usage_actual($1, 1)', [key]);
        await pool.query('DELETE FROM public.usage_tracking WHERE guild_id = $1', [guildId]);
        if (kind === 'voice') {
          await pool.query('DELETE FROM public.guild_daily_usage WHERE guild_id = $1', [guildId]);
        }
        const lockerPid = (await locker.query('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        const recoveryPid = (await recovery.query('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await locker.query('BEGIN');
        await locker.query("SET LOCAL lock_timeout = '250ms'");
        if (kind === 'voice') {
          await locker.query(
            `INSERT INTO public.guild_daily_usage (guild_id, usage_date)
             SELECT guild_id, usage_date FROM public.quota_usage_reservations WHERE idempotency_key = $1`,
            [key]
          );
        } else {
          await locker.query(
            'SELECT 1 FROM public.guild_daily_usage WHERE guild_id = $1 FOR UPDATE',
            [guildId]
          );
        }
        const outcome =
          kind === 'voice'
            ? recovery.query('SELECT public.recover_voice_quota_start($1, 1) AS recovered', [key])
            : kind === 'attempt'
              ? recovery.query('SELECT status FROM public.mark_quota_usage_attempted($1)', [key])
              : recovery.query(
                  "SELECT status FROM public.release_rejected_image_quota_usage($1, $2, $3, 404, 'model_not_found', 'request_fixture')",
                  [key, guildId, userId]
                );
        finished = outcome.catch(() => {});
        let waiting = false;
        for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
          const status = await pool.query<{ waiting: boolean }>(
            'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS waiting',
            [lockerPid, recoveryPid]
          );
          waiting = Boolean(status.rows[0]?.waiting);
          if (!waiting) await Bun.sleep(5);
        }
        expect(waiting).toBe(true);
        if (kind === 'voice') {
          await locker.query(
            'SELECT 1 FROM public.quota_usage_reservations WHERE idempotency_key = $1 FOR UPDATE NOWAIT',
            [key]
          );
        } else {
          await locker.query(
            `INSERT INTO public.usage_tracking (guild_id, user_id, usage_date)
             SELECT guild_id, user_id, usage_date FROM public.quota_usage_reservations
             WHERE idempotency_key = $1
             ON CONFLICT (guild_id, user_id, usage_date) DO NOTHING`,
            [key]
          );
        }
        await locker.query('COMMIT');
        expect((await outcome).rows).toEqual(
          kind === 'voice'
            ? [{ recovered: true }]
            : [{ status: kind === 'attempt' ? 'attempted' : 'released' }]
        );
      } finally {
        await locker.query('ROLLBACK');
        await finished;
        locker.release();
        recovery.release();
        await cleanupFixtures(pool, [guildId]);
        await pool.end();
      }
    }
  );

  test('scoped quota expiry settles and counts only the selected guild', async () => {
    const pool = await openPool();
    const guildId = randomUUID();
    const otherGuildId = randomUUID();
    const key = randomUUID();
    const otherKey = randomUUID();
    const adapter = new AdminAdapter(pool);
    try {
      for (const [scope, id] of [
        [guildId, key],
        [otherGuildId, otherKey]
      ] as const) {
        await installFixture(pool, scope, generousLimits);
        await reserve(pool, {
          key: id,
          guildId: scope,
          userId: 'scope-member',
          resource: 'text_tokens',
          requested: 1,
          minimum: 1
        });
      }
      await pool.query(
        "UPDATE public.quota_usage_reservations SET created_at = NOW()-INTERVAL '1 minute', expires_at = NOW()-INTERVAL '1 second' WHERE guild_id = ANY($1)",
        [[guildId, otherGuildId]]
      );
      expect(await adapter.getQuotaReservationBacklog(guildId)).toMatchObject({ reserved: 1 });
      expect(await adapter.reconcileQuotaUsageReservations(2, { guildId })).toMatchObject({
        released: 1
      });
      expect(await adapter.getQuotaReservationBacklog(guildId)).toMatchObject({ reserved: 0 });
      expect(await adapter.getQuotaReservationBacklog(otherGuildId)).toMatchObject({ reserved: 1 });
    } finally {
      await cleanupFixtures(pool, [guildId, otherGuildId]);
      await pool.end();
    }
  });

  test('a bounded expiry page advances past locked guilds and wraps after reaching the end', async () => {
    const pool = await openPool();
    const holder = await pool.connect();
    const lockedGuild = randomUUID();
    const availableGuild = randomUUID();
    const adapter = new AdminAdapter(pool);
    try {
      await installFixture(pool, lockedGuild, generousLimits);
      await installFixture(pool, availableGuild, generousLimits);
      for (let index = 0; index <= 10; index++) {
        const guildId = index === 10 ? availableGuild : lockedGuild;
        await reserve(pool, {
          key: randomUUID(),
          guildId,
          userId: 'page-member',
          resource: 'text_tokens',
          requested: 1,
          minimum: 1
        });
      }
      await pool.query(
        "UPDATE public.quota_usage_reservations SET created_at = '1999-12-31 00:00:00+00', expires_at = '2000-01-01 00:00:00.000123+00' WHERE guild_id=$1",
        [lockedGuild]
      );
      await pool.query(
        "UPDATE public.quota_usage_reservations SET created_at = '1999-12-31 00:00:00+00', expires_at = '2000-01-01 00:00:00.000124+00' WHERE guild_id=$1",
        [availableGuild]
      );
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM public.guild_daily_usage WHERE guild_id=$1 FOR UPDATE', [
        lockedGuild
      ]);

      const first = await adapter.reconcileQuotaUsageReservations(1);
      expect(first).toMatchObject({
        processed: 0,
        released: 0,
        cursor: { expiry: '2000-01-01 00:00:00.000123+00' }
      });
      const second = await adapter.reconcileQuotaUsageReservations(1, { after: first.cursor });
      expect(second).toMatchObject({ processed: 1, released: 1 });
      expect(await adapter.getQuotaReservationBacklog(availableGuild)).toMatchObject({
        reserved: 0
      });
      const end = await adapter.reconcileQuotaUsageReservations(1, { after: second.cursor });
      expect(end.cursor).toBeUndefined();

      await holder.query('COMMIT');
      expect(await adapter.reconcileQuotaUsageReservations(1, { after: end.cursor })).toMatchObject(
        { released: 1 }
      );
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await cleanupFixtures(pool, [lockedGuild, availableGuild]);
      await pool.end();
    }
  });

  test('repersists a provider outcome after the lease-loss settlement worker fails', async () => {
    const pool = await openPool();
    const directory = mkdtempSync(join(tmpdir(), 'silo-provider-lease-loss-'));
    const journal = new ProviderQuotaJournal(
      new AdminAdapter(pool),
      'fixture-app',
      async () => 'fixture-database',
      directory
    );
    try {
      await journal.prepare();
      journal.beginStart('provider-lease-loss-fixture');
      journal.authorizeStart('provider-lease-loss-fixture');
      chmodSync(directory, 0o755);
      expect(() => journal.recordActual('provider-lease-loss-fixture', 2)).toThrow(
        'must be private'
      );
      const deferred = journal.finishOnLeaseLoss();
      expect(deferred).toEqual([
        { kind: 'actual', key: 'provider-lease-loss-fixture', actual_amount: 2 }
      ]);
      chmodSync(directory, 0o700);
      const missingDatabase = new URL(localConnectionString());
      missingDatabase.pathname = '/missing_disposable_database';
      settleVoiceQuotaOnLeaseLoss(
        { connectionString: missingDatabase.toString(), ssl: false },
        [],
        deferred,
        deadline => journal.retryDeferredPersistenceOnLeaseLoss(deadline)
      );
      const journalPath = join(
        directory,
        readdirSync(directory).find(file => file.endsWith('.sqlite'))!
      );
      const db = openLocalQuotaJournal(journalPath);
      try {
        expect(db.query('SELECT key, actual_amount FROM measurements').all()).toEqual([
          { key: 'provider-lease-loss-fixture', actual_amount: 2 }
        ]);
        expect(db.query('SELECT key FROM authorized_starts').all()).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      chmodSync(directory, 0o700);
      rmSync(directory, { recursive: true, force: true });
      await pool.end();
    }
  });

  test('repersists measured voice quota after the lease-loss settlement worker fails', async () => {
    const pool = await openPool();
    const directory = mkdtempSync(join(tmpdir(), 'silo-voice-lease-loss-'));
    const journal = new VoiceQuotaJournal(
      new AdminAdapter(pool),
      'fixture-app',
      'fixture-database',
      directory
    );
    try {
      await journal.assertReady();
      journal.begin('voice-lease-loss-fixture');
      journal.authorize('voice-lease-loss-fixture', 10);
      chmodSync(directory, 0o755);
      journal.record('voice-lease-loss-fixture', 2, false);
      let deferred: [string, number][] = [];
      journal.finishOnLeaseLoss(measurements => {
        deferred = measurements;
      });
      expect(deferred).toEqual([['voice-lease-loss-fixture', 2]]);
      chmodSync(directory, 0o700);
      const missingDatabase = new URL(localConnectionString());
      missingDatabase.pathname = '/missing_disposable_database';
      settleVoiceQuotaOnLeaseLoss(
        { connectionString: missingDatabase.toString(), ssl: false },
        deferred,
        [],
        deadline => journal.retryDeferredPersistenceOnLeaseLoss(deadline)
      );
      const name = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
      const db = openLocalQuotaJournal(join(directory, name));
      try {
        expect(db.query('SELECT reservation_key, minutes FROM pending').all()).toEqual([
          { reservation_key: 'voice-lease-loss-fixture', minutes: 2 }
        ]);
        expect(db.query('SELECT reservation_key FROM voice_starts').all()).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      chmodSync(directory, 0o700);
      rmSync(directory, { recursive: true, force: true });
      await pool.end();
    }
  });

  test('preserves existing data when historical quota and policy SQL are replayed in a transaction', async () => {
    const pool = await openPool();
    const guildId = '5'.repeat(18);
    const key = randomUUID();
    const managedPolicy = '20261002232142_managed_guild_policies.sql';
    const filenames = ['027_atomic_quota_reservations.sql', managedPolicy];
    try {
      await assertMigrationInstalled(pool);
      await installFixture(pool, guildId, generousLimits);
      await reserve(pool, {
        key,
        guildId,
        userId: 'replay-user',
        resource: 'text_tokens',
        requested: 10,
        minimum: 10
      });
      await pool.query(
        "INSERT INTO app_private.guild_persona_policies (guild_id, policy, revision) VALUES ($1, $2, 'replay-fixture')",
        [guildId, { safeguardsEnabled: false }]
      );
      const snapshot = async (client: Pick<Pool, 'query'> = pool) => {
        const quota = await client.query(
          'SELECT to_jsonb(r) AS state FROM public.quota_usage_reservations r WHERE idempotency_key = $1',
          [key]
        );
        const policy = await client.query(
          'SELECT to_jsonb(p) AS state FROM app_private.guild_persona_policies p WHERE guild_id = $1',
          [guildId]
        );
        const pricing = await client.query(
          "SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY to_jsonb(p)::text), '[]'::jsonb) AS state FROM public.provider_pricing p"
        );
        return [quota.rows, policy.rows, pricing.rows];
      };
      const before = await snapshot();
      const legacyReplay = await pool.connect();
      try {
        await legacyReplay.query('BEGIN');
        for (const filename of filenames) {
          const sql = readFileSync(
            new URL(`../../../../../supabase/migrations/${filename}`, import.meta.url),
            'utf8'
          );
          await legacyReplay.query(sql);
          await legacyReplay.query(sql);
        }
        expect(await snapshot(legacyReplay)).toEqual(before);
      } finally {
        await legacyReplay.query('ROLLBACK');
        legacyReplay.release();
      }
      expect(await snapshot()).toEqual(before);
    } finally {
      await pool.query('DELETE FROM app_private.guild_persona_policies WHERE guild_id = $1', [
        guildId
      ]);
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
    }
  });

  test('serializes guild capacity and globally idempotent keys', async () => {
    const pool = await openPool();
    const runId = randomUUID();
    const guildIds = [
      `quota-image-${runId}`,
      `quota-partial-${runId}`,
      `quota-user-${runId}`,
      `quota-exempt-${runId}`,
      `quota-key-a-${runId}`,
      `quota-key-b-${runId}`
    ];

    try {
      await assertMigrationInstalled(pool);
      await installFixture(pool, guildIds[0]!, { ...generousLimits, images: 2 });
      await installFixture(pool, guildIds[1]!, { ...generousLimits, textTokens: 10 });
      await installFixture(pool, guildIds[2]!, generousLimits, {
        ...generousLimits,
        textTokens: 3
      });
      await installFixture(pool, guildIds[3]!, zeroLimits, zeroLimits, true);
      await installFixture(pool, guildIds[4]!, generousLimits);
      await installFixture(pool, guildIds[5]!, generousLimits);

      const imageRace = await Promise.all([
        reserve(pool, {
          key: `${runId}:image-a`,
          guildId: guildIds[0]!,
          userId: 'user-a',
          resource: 'images',
          requested: 2,
          minimum: 2
        }),
        reserve(pool, {
          key: `${runId}:image-b`,
          guildId: guildIds[0]!,
          userId: 'user-b',
          resource: 'images',
          requested: 2,
          minimum: 2
        })
      ]);
      expect(imageRace.filter(row => row.allowed)).toHaveLength(1);
      expect(imageRace.filter(row => !row.allowed)).toHaveLength(1);
      expect(imageRace.reduce((total, row) => total + row.reserved_amount, 0)).toBe(2);
      expect(imageRace.find(row => !row.allowed)).toMatchObject({
        status: 'released',
        reason: 'insufficient_quota',
        reserved_amount: 0
      });

      const firstPartial = await reserve(pool, {
        key: `${runId}:partial-first`,
        guildId: guildIds[1]!,
        userId: 'partial-user',
        resource: 'text_tokens',
        requested: 7,
        minimum: 7
      });
      const secondPartial = await reserve(pool, {
        key: `${runId}:partial-second`,
        guildId: guildIds[1]!,
        userId: 'partial-user',
        resource: 'text_tokens',
        requested: 8,
        minimum: 3
      });
      expect(firstPartial.reserved_amount).toBe(7);
      expect(secondPartial.allowed).toBe(true);
      expect(secondPartial.reserved_amount).toBe(3);
      expect(secondPartial.remaining).toBe(0);
      const repeatedPartial = await reserve(pool, {
        key: `${runId}:partial-first`,
        guildId: guildIds[1]!,
        userId: 'partial-user',
        resource: 'text_tokens',
        requested: 7,
        minimum: 7
      });
      expect(repeatedPartial).toMatchObject({
        idempotency_key: firstPartial.idempotency_key,
        status: 'reserved',
        allowed: false,
        reason: 'idempotency_key_already_reserved',
        reserved_amount: 7
      });

      const databaseOwnedUserLimit = await reserve(pool, {
        key: `${runId}:user-limit`,
        guildId: guildIds[2]!,
        userId: 'limited-user',
        resource: 'text_tokens',
        requested: 7,
        minimum: 2
      });
      expect(databaseOwnedUserLimit.user_limit).toBe(3);
      expect(databaseOwnedUserLimit.reserved_amount).toBe(3);

      const exemptReservation = await reserve(pool, {
        key: `${runId}:exempt`,
        guildId: guildIds[3]!,
        userId: 'exempt-user',
        resource: 'text_tokens',
        requested: 100,
        minimum: 100
      });
      expect(exemptReservation).toMatchObject({
        allowed: true,
        quota_exempt: true,
        reserved_amount: 100,
        remaining: null
      });

      const sharedKey = `${runId}:global-key`;
      const sharedKeyRace = await Promise.allSettled([
        reserve(pool, {
          key: sharedKey,
          guildId: guildIds[4]!,
          userId: 'key-user-a',
          resource: 'text_tokens',
          requested: 1,
          minimum: 1
        }),
        reserve(pool, {
          key: sharedKey,
          guildId: guildIds[5]!,
          userId: 'key-user-b',
          resource: 'text_tokens',
          requested: 1,
          minimum: 1
        })
      ]);
      expect(sharedKeyRace.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const keyRejection = sharedKeyRace.find(result => result.status === 'rejected');
      expect(keyRejection?.status).toBe('rejected');
      expect(String((keyRejection as PromiseRejectedResult).reason)).toContain(
        'parameters do not match'
      );

      await expect(
        reserve(pool, {
          key: `${runId}:media-mismatch`,
          guildId: guildIds[0]!,
          userId: 'user-a',
          resource: 'images',
          requested: 2,
          minimum: 1
        })
      ).rejects.toThrow('require an exact grant');
      await expect(
        reserve(pool, {
          key: `${runId}:zero`,
          guildId: guildIds[0]!,
          userId: 'user-a',
          resource: 'text_tokens',
          requested: 0,
          minimum: 0
        })
      ).rejects.toThrow('positive integer');
    } finally {
      await cleanupFixtures(pool, guildIds);
      await pool.end();
    }
  }, 30_000);

  test('makes lifecycle transitions exactly once and reconciles expiry conservatively', async () => {
    const pool = await openPool();
    const runId = randomUUID();
    const guildIds = [
      `quota-life-${runId}`,
      `quota-release-${runId}`,
      `quota-reconcile-${runId}`,
      `quota-lazy-${runId}`
    ];

    try {
      await assertMigrationInstalled(pool);
      for (const guildId of guildIds) await installFixture(pool, guildId, generousLimits);

      const lifecycleKey = `${runId}:lifecycle`;
      const lifecycleReservation = await reserve(pool, {
        key: lifecycleKey,
        guildId: guildIds[0]!,
        userId: 'lifecycle-user',
        resource: 'text_tokens',
        requested: 8,
        minimum: 4
      });
      const firstAttempt = await lifecycle(pool, 'mark_quota_usage_attempted', lifecycleKey);
      const secondAttempt = await lifecycle(pool, 'mark_quota_usage_attempted', lifecycleKey);
      expect(firstAttempt.idempotent).toBe(false);
      expect(secondAttempt.idempotent).toBe(true);
      await expect(
        lifecycle(pool, 'release_quota_usage', lifecycleKey, 'too_late')
      ).rejects.toThrow('cannot be released');
      await expect(lifecycle(pool, 'commit_quota_usage', lifecycleKey, 0)).rejects.toThrow(
        'positive integer'
      );

      const concurrentCommits = await Promise.all([
        lifecycle(pool, 'commit_quota_usage', lifecycleKey, 13),
        lifecycle(pool, 'commit_quota_usage', lifecycleKey, 13)
      ]);
      expect(concurrentCommits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: 'committed',
            reserved_amount: 8,
            actual_amount: 13,
            idempotent: false
          }),
          expect.objectContaining({
            status: 'committed',
            reserved_amount: 8,
            actual_amount: 13,
            idempotent: true
          })
        ])
      );
      await expect(lifecycle(pool, 'commit_quota_usage', lifecycleKey, 12)).rejects.toThrow(
        'does not match'
      );

      const counters = await pool.query<{
        text_tokens_used: number;
        text_requests: number;
        total_text_tokens: number;
      }>(
        `SELECT ut.text_tokens_used, ut.text_requests, gdu.total_text_tokens
         FROM public.usage_tracking ut
         JOIN public.guild_daily_usage gdu
           ON gdu.guild_id = ut.guild_id AND gdu.usage_date = ut.usage_date
         WHERE ut.guild_id = $1 AND ut.user_id = 'lifecycle-user'`,
        [guildIds[0]]
      );
      expect(counters.rows[0]).toMatchObject({
        text_tokens_used: 13,
        text_requests: 1,
        total_text_tokens: 13
      });
      expect(lifecycleReservation.usage_date).toEqual(concurrentCommits[0]!.usage_date);

      await pool.query(`UPDATE public.guild_quotas SET quota_exempt = TRUE WHERE guild_id = $1`, [
        guildIds[0]
      ]);
      const overflowKey = `${runId}:overflow`;
      await reserve(pool, {
        key: overflowKey,
        guildId: guildIds[0]!,
        userId: 'overflow-user',
        resource: 'text_tokens',
        requested: 1,
        minimum: 1
      });
      await lifecycle(pool, 'mark_quota_usage_attempted', overflowKey);
      await pool.query(
        `UPDATE public.usage_tracking
         SET text_tokens_used = 2147483640
         WHERE guild_id = $1 AND user_id = 'overflow-user'
           AND usage_date = public.quota_local_date()`,
        [guildIds[0]]
      );
      await expect(lifecycle(pool, 'commit_quota_usage', overflowKey, 10)).rejects.toThrow(
        'quota counter overflow'
      );
      const overflowState = await pool.query<{
        status: string;
        actual_amount: number | null;
        text_tokens_used: number;
      }>(
        `SELECT r.status, r.actual_amount, ut.text_tokens_used
         FROM public.quota_usage_reservations r
         JOIN public.usage_tracking ut
           ON ut.guild_id = r.guild_id
          AND ut.user_id = r.user_id
          AND ut.usage_date = r.usage_date
         WHERE r.idempotency_key = $1`,
        [overflowKey]
      );
      expect(overflowState.rows[0]).toEqual({
        status: 'attempted',
        actual_amount: null,
        text_tokens_used: 2147483640
      });

      const releaseKey = `${runId}:release`;
      await reserve(pool, {
        key: releaseKey,
        guildId: guildIds[1]!,
        userId: 'release-user',
        resource: 'text_tokens',
        requested: 3,
        minimum: 1
      });
      const firstRelease = await lifecycle(pool, 'release_quota_usage', releaseKey, 'cancelled');
      const secondRelease = await lifecycle(pool, 'release_quota_usage', releaseKey, 'cancelled');
      expect(firstRelease.idempotent).toBe(false);
      expect(secondRelease.idempotent).toBe(true);
      await expect(
        lifecycle(pool, 'release_quota_usage', releaseKey, 'different_reason')
      ).rejects.toThrow('does not match');
      await expect(lifecycle(pool, 'mark_quota_usage_attempted', releaseKey)).rejects.toThrow(
        'cannot be attempted'
      );

      const reconcileKey = `${runId}:reconcile`;
      await reserve(pool, {
        key: reconcileKey,
        guildId: guildIds[2]!,
        userId: 'reconcile-user',
        resource: 'text_tokens',
        requested: 6,
        minimum: 6
      });
      await lifecycle(pool, 'mark_quota_usage_attempted', reconcileKey);
      await pool.query(`SELECT public.record_quota_usage_actual($1, $2)`, [reconcileKey, 9]);
      await pool.query(
        `UPDATE public.quota_usage_reservations
         SET created_at = TIMESTAMPTZ '1900-01-01 00:00:00+00',
             attempted_at = TIMESTAMPTZ '1900-06-01 00:00:00+00',
             expires_at = TIMESTAMPTZ '1901-01-01 00:00:00+00'
         WHERE idempotency_key = $1`,
        [reconcileKey]
      );
      const reconciled = await pool.query<{
        processed: number;
        committed: number;
        released: number;
        failed: number;
      }>('SELECT * FROM public.reconcile_expired_quota_reservations(1)');
      expect(reconciled.rows[0]).toEqual({ processed: 1, committed: 1, released: 0, failed: 0 });
      await expect(
        pool.query('SELECT * FROM public.reconcile_expired_quota_reservations(0)')
      ).rejects.toThrow('between 1 and 1000');

      const reconciledReservation = await pool.query<{
        status: string;
        actual_amount: number;
      }>(
        `SELECT status, actual_amount
         FROM public.quota_usage_reservations
         WHERE idempotency_key = $1`,
        [reconcileKey]
      );
      expect(reconciledReservation.rows[0]).toEqual({ status: 'committed', actual_amount: 9 });

      const legacyImageKey = `${runId}:legacy-unattempted-image`;
      await reserve(pool, {
        key: legacyImageKey,
        guildId: guildIds[3]!,
        userId: 'legacy-image-user',
        resource: 'images',
        requested: 1,
        minimum: 1
      });
      await pool.query(
        `UPDATE public.quota_usage_reservations
         SET settlement_version = NULL,
             created_at = TIMESTAMPTZ '1900-01-01 00:00:00+00',
             expires_at = TIMESTAMPTZ '1901-01-01 00:00:00+00'
         WHERE idempotency_key = $1`,
        [legacyImageKey]
      );
      const legacyReconciled = await pool.query(
        'SELECT * FROM public.reconcile_expired_quota_reservations(1)'
      );
      expect(legacyReconciled.rows[0]).toMatchObject({ committed: 0, released: 1, failed: 0 });
      const legacyImage = await pool.query(
        `SELECT status, reason FROM public.quota_usage_reservations WHERE idempotency_key = $1`,
        [legacyImageKey]
      );
      expect(legacyImage.rows[0]).toEqual({ status: 'released', reason: 'expired_before_attempt' });

      const lazyKey = `${runId}:lazy-expired`;
      await reserve(pool, {
        key: lazyKey,
        guildId: guildIds[3]!,
        userId: 'lazy-user',
        resource: 'text_tokens',
        requested: 100,
        minimum: 100
      });
      await pool.query(
        `UPDATE public.quota_usage_reservations
         SET created_at = TIMESTAMPTZ '1902-01-01 00:00:00+00',
             expires_at = TIMESTAMPTZ '1903-01-01 00:00:00+00'
         WHERE idempotency_key = $1`,
        [lazyKey]
      );
      const replacement = await reserve(pool, {
        key: `${runId}:lazy-replacement`,
        guildId: guildIds[3]!,
        userId: 'lazy-user',
        resource: 'text_tokens',
        requested: 100,
        minimum: 100
      });
      expect(replacement).toMatchObject({ allowed: true, reserved_amount: 100 });
      const expired = await pool.query<{ status: string; reason: string }>(
        `SELECT status, reason
         FROM public.quota_usage_reservations
         WHERE idempotency_key = $1`,
        [lazyKey]
      );
      expect(expired.rows[0]).toEqual({ status: 'released', reason: 'expired_before_attempt' });
    } finally {
      await cleanupFixtures(pool, guildIds);
      await pool.end();
    }
  }, 30_000);

  test('keeps legacy increments under the same guild ceiling and backend-only permissions', async () => {
    const pool = await openPool();
    const runId = randomUUID();
    const guildIds = [`quota-legacy-${runId}`, `quota-service-${runId}`];

    try {
      await assertMigrationInstalled(pool);
      await installFixture(pool, guildIds[0]!, { ...generousLimits, images: 1 });
      await installFixture(pool, guildIds[1]!, generousLimits);

      const activeKey = `${runId}:legacy-active`;
      await reserve(pool, {
        key: activeKey,
        guildId: guildIds[0]!,
        userId: 'reservation-user',
        resource: 'images',
        requested: 1,
        minimum: 1
      });
      const blockedByReservation = await pool.query<{ success: boolean }>(
        `SELECT * FROM public.increment_usage_atomic($1, $2, 'images', 1, 10)`,
        [guildIds[0], 'legacy-user-a']
      );
      expect(blockedByReservation.rows[0]?.success).toBe(false);
      await lifecycle(pool, 'release_quota_usage', activeKey, 'not_started');

      const legacyRace = await Promise.all([
        pool.query<{ success: boolean }>(
          `SELECT * FROM public.increment_usage_atomic($1, $2, 'images', 1, 10)`,
          [guildIds[0], 'legacy-user-a']
        ),
        pool.query<{ success: boolean }>(
          `SELECT * FROM public.increment_usage_atomic($1, $2, 'images', 1, 10)`,
          [guildIds[0], 'legacy-user-b']
        )
      ]);
      expect(legacyRace.filter(result => result.rows[0]?.success)).toHaveLength(1);
      const guildUsage = await pool.query<{ total_images: number }>(
        `SELECT total_images
         FROM public.guild_daily_usage
         WHERE guild_id = $1 AND usage_date = public.quota_local_date()`,
        [guildIds[0]]
      );
      expect(guildUsage.rows[0]?.total_images).toBe(1);

      const permissions = await pool.query<{
        anon_execute: boolean;
        authenticated_execute: boolean;
        service_execute: boolean;
        rls_enabled: boolean;
      }>(
        `SELECT
           has_function_privilege(
             'anon',
             'public.reserve_quota_usage(text,text,text,text,text,integer,integer)',
             'EXECUTE'
           ) AS anon_execute,
           has_function_privilege(
             'authenticated',
             'public.reserve_quota_usage(text,text,text,text,text,integer,integer)',
             'EXECUTE'
           ) AS authenticated_execute,
           has_function_privilege(
             'service_role',
             'public.reserve_quota_usage(text,text,text,text,text,integer,integer)',
             'EXECUTE'
           ) AS service_execute,
           relrowsecurity AS rls_enabled
         FROM pg_catalog.pg_class
         WHERE oid = 'public.quota_usage_reservations'::regclass`
      );
      expect(permissions.rows[0]).toEqual({
        anon_execute: false,
        authenticated_execute: false,
        service_execute: true,
        rls_enabled: true
      });

      // Role execution is checked separately by quota-role-contract.sql using psql.
      // The application connection must not acquire permission to impersonate API roles.
    } finally {
      await cleanupFixtures(pool, guildIds);
      await pool.end();
    }
  }, 30_000);
});

test.skipIf(!RUN_DATABASE_TESTS)(
  'duplicate concurrent interactions authorize one production quota execution',
  async () => {
    const { AdminAdapter } = await import('../../database/admin-adapter');
    const { PermissionManager } = await import('../../permissions/manager');
    const { QuotaMiddleware } = await import('../../middleware/quota');
    const pool = await openPool();
    const guildId = `quota-command-${randomUUID()}`;
    try {
      await assertMigrationInstalled(pool);
      await installFixture(pool, guildId, generousLimits);
      const admin = new AdminAdapter(pool);
      const quota = new QuotaMiddleware(admin, new PermissionManager(admin));
      const operationKey = `discord:${randomUUID()}:search`;
      let paidCalls = 0;
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          quota.executeReserved({
            operationKey,
            guildId,
            userId: 'requester',
            usageType: 'text_tokens',
            requestedAmount: 7,
            member: { permissions: { has: () => false }, communicationDisabledUntil: null } as any,
            execute: async () => {
              paidCalls++;
              await new Promise(resolve => setTimeout(resolve, 20));
              return 3;
            },
            getActualAmount: value => value
          })
        )
      );
      expect(results.filter(result => result.allowed)).toHaveLength(1);
      expect(paidCalls).toBe(1);
      const result = await pool.query(
        'SELECT text_tokens_used, text_requests FROM public.usage_tracking WHERE guild_id = $1 AND user_id = $2',
        [guildId, 'requester']
      );
      expect(result.rows[0]).toMatchObject({ text_tokens_used: 3, text_requests: 1 });
    } finally {
      await cleanupFixtures(pool, [guildId]);
      await pool.end();
    }
  },
  30_000
);

test.skipIf(!RUN_DATABASE_TESTS).each([
  ['generated image', 'success', 'committed', 2, 1],
  ['local classifier unavailable before dispatch', 'local-unavailable', 'released', 0, 0],
  ['generated bytes rejected locally', 'local-denied', 'committed', 2, 1],
  ['output rejected after generation', 'rejected-output', 'committed', 2, 1],
  ['missing output verdict after generation', 'unknown-output', 'committed', 2, 1],
  ['unknown provider outcome', 'disconnect', 'attempted', 1, 0],
  ['provider rate limited', 'rate-limit', 'attempted', 1, 0],
  ['prompt denied', 'denied', undefined, 0, 0],
  ['member outside the guild', 'wrong-guild', undefined, 0, 0]
] as const)(
  'draw regression with real SDK and PostgreSQL: %s',
  async (_label, outcome, expectedStatus, expectedRequests, expectedUsage) => {
    const { GuildMember } = await import('discord.js');
    const { createMockInteraction } = await import('@silo/core/test-setup');
    const { DrawCommand } = await import('../../commands/draw');
    const { PermissionManager } = await import('../../permissions/manager');
    const { QuotaMiddleware } = await import('../../middleware/quota');
    const { ProviderRegistry } = await import('../../providers/registry');
    const pool = await openPool();
    const guildId = `draw-fixture-${randomUUID()}`;
    const interactionId = randomUUID();
    const prompt = 'A blue square on a white background';
    const baseURL = 'https://provider.invalid/v1';
    const endpoint = `${baseURL}/images/generations`;
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nX0AAAAASUVORK5CYII=';
    const outbound: Array<{ method: string; url: string; body: unknown }> = [];
    const { fetch: originalFetch, Request } = globalThis;
    const originalBaseURL = process.env.OPENAI_BASE_URL;
    const ready = spyOn(localMediaSafety, 'ready').mockImplementation(async () => {
      if (outcome === 'local-unavailable') throw new Error(unavailable);
    });
    const approve = spyOn(localMediaSafety, 'approve').mockImplementation(async () => {
      if (outcome === 'local-denied') throw new Error(denied);
    });
    try {
      await installFixture(pool, guildId, generousLimits);
      // Capture the installed SDK's HTTP request without opening a network connection.
      process.env.OPENAI_BASE_URL = baseURL;
      globalThis.fetch = (async (input, init) => {
        const request =
          input instanceof Request ? new Request(input, init) : new Request(String(input), init);
        const captured = { method: request.method, url: request.url, body: undefined as unknown };
        outbound.push(captured);
        if (request.method === 'POST' && request.url === baseURL + '/moderations') {
          captured.body = await request.json();
          return Response.json({
            results:
              outcome === 'unknown-output' ? [] : [{ flagged: outcome === 'rejected-output' }]
          });
        }
        if (request.method !== 'POST' || request.url !== endpoint) {
          throw new Error('Unexpected SDK request in draw fixture');
        }
        captured.body = await request.json();
        if (outcome === 'disconnect') throw new TypeError('Synthetic connection closed');
        if (outcome === 'rate-limit') {
          return Response.json({ error: { message: 'Synthetic rate limit' } }, { status: 429 });
        }
        return Response.json({ created: 1, data: [{ b64_json: png }] });
      }) as typeof fetch;
      const registry = new ProviderRegistry({
        providers: { openai: { apiKey: 'fixture-only' } },
        features: { enableRAG: false }
      } as ConstructorParameters<typeof ProviderRegistry>[0]);
      const admin = new AdminAdapter(pool);
      const quota = new QuotaMiddleware(admin, new PermissionManager(admin));
      const command = new DrawCommand(registry, quota, undefined, async () => ({
        allowed: outcome !== 'denied',
        processedPrompt: prompt,
        userMessage: outcome === 'denied' ? 'Synthetic prompt denial' : undefined
      }));
      type DrawInteraction = Parameters<typeof command.execute>[0];

      const createInteraction = () => {
        const packet = createMockInteraction({ guildId, userId: 'requester', options: { prompt } });
        const member = Object.create(GuildMember.prototype);
        Object.defineProperties(member, {
          user: { value: packet.user },
          guild: { value: { id: outcome === 'wrong-guild' ? 'another-guild' : guildId } },
          permissions: { value: { has: () => false } }
        });
        return Object.assign(packet, { id: interactionId, member });
      };
      const first = createInteraction();
      const duplicate = createInteraction();
      await command.execute(first as unknown as DrawInteraction);
      await command.execute(duplicate as unknown as DrawInteraction);

      expect(outbound).toHaveLength(expectedRequests);
      if (expectedRequests) {
        expect(outbound[0]).toMatchObject({
          url: endpoint,
          method: 'POST',
          body: { model: 'gpt-image-2.5-flare', prompt, size: '1024x1024', quality: 'auto', n: 1 }
        });
      }
      if (expectedRequests === 2) {
        expect(outbound[1]).toMatchObject({
          method: 'POST',
          url: baseURL + '/moderations',
          body: {
            model: 'omni-moderation-latest',
            input: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + png } }]
          }
        });
      }
      if (outcome === 'success') {
        expect(first._getReplies()).toEqual([
          expect.objectContaining({
            files: [expect.objectContaining({ attachment: Buffer.from(png, 'base64') })]
          })
        ]);
      } else {
        expect(first._getReplies()).toHaveLength(1);
        expect(first._getReplies()[0]).not.toHaveProperty('files');
      }
      expect(duplicate._getReplies()).toHaveLength(1);
      expect(duplicate._getReplies()[0]).not.toHaveProperty('files');
      const reservations = await pool.query(
        'SELECT status FROM public.quota_usage_reservations WHERE guild_id = $1',
        [guildId]
      );
      expect(reservations.rows).toEqual(expectedStatus ? [{ status: expectedStatus }] : []);
      const usage = await pool.query(
        'SELECT images_used, image_requests FROM public.usage_tracking WHERE guild_id = $1',
        [guildId]
      );
      expect(usage.rows[0]?.images_used ?? 0).toBe(expectedUsage);
      expect(usage.rows[0]?.image_requests ?? 0).toBe(expectedUsage);
    } finally {
      ready.mockRestore();
      approve.mockRestore();
      globalThis.fetch = originalFetch;
      if (originalBaseURL === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = originalBaseURL;
      try {
        await cleanupFixtures(pool, [guildId]);
      } finally {
        await pool.end();
      }
    }
  },
  30_000
);

const RUN_INGRESS_DATABASE_TESTS = process.env.RUN_INGRESS_DB_TESTS === 'true';

describe.skipIf(!RUN_INGRESS_DATABASE_TESTS)('PostgreSQL ingress concurrency and restart', () => {
  test('keeps migration and ingress control tables backend-only', async () => {
    const adapter = new PostgresAdapter(localConnectionString(), { ssl: false });
    try {
      await adapter.connect();
      const result = await adapter.pool.query<{
        table_name: string;
        row_security: boolean;
        api_roles_blocked: boolean;
        backend_select: boolean;
        backend_insert: boolean;
        backend_delete: boolean;
        acl_policy: boolean;
      }>(
        `SELECT
           table_name,
           c.relrowsecurity AS row_security,
           NOT EXISTS (
             SELECT 1
             FROM pg_roles role
             WHERE role.rolname IN ('anon', 'authenticated', 'service_role', 'authenticator')
               AND (
                 has_table_privilege(role.oid, c.oid, 'SELECT')
                 OR has_table_privilege(role.oid, c.oid, 'INSERT')
                 OR has_table_privilege(role.oid, c.oid, 'UPDATE')
                 OR has_table_privilege(role.oid, c.oid, 'DELETE')
               )
           ) AS api_roles_blocked,
           has_table_privilege(current_user, format('public.%I', table_name), 'SELECT')
             AS backend_select,
           has_table_privilege(current_user, format('public.%I', table_name), 'INSERT')
             AS backend_insert,
           has_table_privilege(current_user, format('public.%I', table_name), 'DELETE')
             AS backend_delete,
           EXISTS (
             SELECT 1
             FROM pg_policy policy
             WHERE policy.polrelid = c.oid
               AND policy.polname = table_name || '_backend_acl'
               AND policy.polpermissive
               AND policy.polcmd = '*'
               AND 0 = ANY(policy.polroles)
               AND pg_get_expr(policy.polqual, policy.polrelid) = 'true'
               AND pg_get_expr(policy.polwithcheck, policy.polrelid) = 'true'
           ) AS acl_policy
         FROM unnest(ARRAY['schema_migrations', 'assistant_message_ingress']) AS table_name
         JOIN pg_class c ON c.oid = format('public.%I', table_name)::regclass
         ORDER BY table_name`
      );

      expect(result.rows).toEqual([
        {
          table_name: 'assistant_message_ingress',
          row_security: true,
          api_roles_blocked: true,
          backend_select: true,
          backend_insert: true,
          backend_delete: true,
          acl_policy: true
        },
        {
          table_name: 'schema_migrations',
          row_security: true,
          api_roles_blocked: true,
          backend_select: true,
          backend_insert: true,
          backend_delete: true,
          acl_policy: true
        }
      ]);
    } finally {
      await adapter.disconnect();
    }
  });

  test('concurrent adapters and a fresh connection cannot replay claimed ingress', async () => {
    const first = new PostgresAdapter(localConnectionString(), { ssl: false });
    const second = new PostgresAdapter(localConnectionString(), { ssl: false });
    const message = {
      messageId: 'ingress-fixture-' + randomUUID(),
      guildId: 'fixture-guild',
      channelId: 'fixture-channel',
      userId: 'fixture-user'
    };
    let firstEnded = false;
    try {
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          (index % 2 ? first : second).claimAssistantMessage(message)
        )
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      await first.pool.end();
      firstEnded = true;
      const restarted = new PostgresAdapter(localConnectionString(), { ssl: false });
      try {
        expect(await restarted.claimAssistantMessage(message)).toBe(false);
      } finally {
        await restarted.pool.end();
      }
      const rows = await second.pool.query(
        'SELECT * FROM assistant_message_ingress WHERE message_id=$1',
        [message.messageId]
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.user_id).toBe(message.userId);
    } finally {
      await second.pool.query('DELETE FROM assistant_message_ingress WHERE message_id=$1', [
        message.messageId
      ]);
      await Promise.all([...(firstEnded ? [] : [first.pool.end()]), second.pool.end()]);
    }
  });
  test('cleanup expires old claims and preserves recent admission', async () => {
    const adapter = new PostgresAdapter(localConnectionString(), { ssl: false });
    const ids = ['ingress-old-', 'ingress-recent-'].map(prefix => prefix + randomUUID());
    try {
      for (const messageId of ids)
        await adapter.claimAssistantMessage({
          messageId,
          guildId: 'fixture-guild',
          channelId: 'fixture-channel',
          userId: 'fixture-user'
        });
      await adapter.pool.query(
        "UPDATE assistant_message_ingress SET created_at=NOW()-INTERVAL '91 days' WHERE message_id=$1",
        [ids[0]]
      );
      await adapter.cleanupAssistantMessageIngress();
      const rows = await adapter.pool.query(
        'SELECT message_id FROM assistant_message_ingress WHERE message_id=ANY($1::text[])',
        [ids]
      );
      expect(rows.rows.map(row => row.message_id)).toEqual([ids[1]]);
    } finally {
      await adapter.pool.query(
        'DELETE FROM assistant_message_ingress WHERE message_id=ANY($1::text[])',
        [ids]
      );
      await adapter.pool.end();
    }
  });
});
