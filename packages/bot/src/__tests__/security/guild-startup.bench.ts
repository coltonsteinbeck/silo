// Synthetic already-registered Discord caches. Only a temporary PostgreSQL table is used.
import { performance } from 'node:perf_hooks';
import type { Client as DiscordClient } from 'discord.js';
import { Client, type Pool } from 'pg';
import { guildManager } from '../../security/guild-manager';

const target = new URL(process.env.SILO_REGRESSION_DATABASE_URL ?? 'about:blank');
if (
  !/^postgres(ql)?:$/.test(target.protocol) ||
  target.hostname !== '127.0.0.1' ||
  !target.port ||
  target.search ||
  target.hash ||
  !/^\/silo_regression_[a-f0-9]{32}$/.test(target.pathname)
) {
  throw new Error('Set SILO_REGRESSION_DATABASE_URL to a disposable loopback regression database');
}
const db = new Client({ connectionString: target.href });
await db.connect();
try {
  await db.query(`
    SET search_path = pg_temp;
    CREATE TEMP TABLE guild_registry (guild_id text PRIMARY KEY, is_active boolean);
    INSERT INTO guild_registry SELECT g::text, g % 5 <> 0 FROM generate_series(1,1000) g;
    ANALYZE guild_registry;
  `);
  for (const [size, delay] of [
    [1, 0],
    [5, 0],
    [20, 0],
    [100, 0],
    [100, 5],
    [1000, 0]
  ] as const) {
    const cache = new Map(
      Array.from({ length: size }, (_, i) => {
        const id = String(i + 1);
        return [id, { id }] as const;
      })
    );
    let calls = 0;
    let returned = 0;
    const pool = {
      async query(sql: string, values: unknown[]) {
        calls++;
        if (!sql.trim().startsWith('SELECT')) throw new Error('Unexpected registry write');
        if (delay) await Bun.sleep(delay);
        const result = await db.query(sql, values);
        returned += result.rows.length;
        return result;
      }
    };
    guildManager.init(pool as unknown as Pool, { guilds: { cache } } as unknown as DiscordClient);
    const samples: number[] = [];
    for (let run = 0; run < 4; run++) {
      calls = 0;
      returned = 0;
      const start = performance.now();
      const result = await guildManager.ensureGuildsRegistered();
      const ms = performance.now() - start;
      if (returned !== size || result.synced || result.skipped !== size)
        throw new Error('Unexpected sync result');
      if (run) samples.push(ms);
    }
    console.info({ size, delay, calls, medianMs: samples.sort((a, b) => a - b)[1] });
  }
} finally {
  await db.end();
}
