// Run with Bun in a disposable loopback PostgreSQL database. Only temporary tables are used.
import { performance } from 'node:perf_hooks';
import { Client, type Pool } from 'pg';
import { AdminAdapter } from '../../database/admin-adapter';
import { CostAggregator } from '../../services/cost-aggregator';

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
const checkout = {
  on: db.on.bind(db),
  removeListener: db.removeListener.bind(db),
  release() {}
};
try {
  const migration = await Bun.file(
    new URL('../../../../../supabase/migrations/009_guild_cost_tracking.sql', import.meta.url)
  ).text();
  const summary = migration.match(/CREATE TABLE IF NOT EXISTS guild_cost_summary [^;]+;/)?.[0];
  if (!summary) throw new Error('Missing cost summary schema');
  await db.query(`
    SET search_path = pg_temp;
    CREATE TEMP TABLE analytics_events (
      guild_id text, created_at timestamptz, provider text, command text, success boolean,
      input_tokens integer, output_tokens integer, duration_ms integer, estimated_cost_usd decimal(10,6)
    );
    CREATE INDEX ON analytics_events (guild_id, created_at DESC);
    ${summary.replace('CREATE TABLE', 'CREATE TEMP TABLE')}
    ALTER TABLE guild_cost_summary ADD COLUMN unknown_cost_events bigint;
  `);
  for (const [guilds, events, delay] of [
    [1, 10, 0],
    [5, 10, 0],
    [5, 10, 5],
    [100, 10, 0],
    [100, 10, 5],
    [1000, 10, 0],
    [1, 100000, 0]
  ] as const) {
    await db.query('TRUNCATE analytics_events, guild_cost_summary');
    await db.query(
      `
      INSERT INTO analytics_events
      SELECT g::text, now() - (e % 35) * interval '1 day',
        (ARRAY['a','b',NULL])[1+e%3], (ARRAY['draw','speak',NULL,'text'])[1+e%4],
        e%5<>0, g, e, 60000, CASE WHEN e%7<>0 THEN g*0.000123 END
      FROM generate_series(1,$1::integer) g CROSS JOIN generate_series(1,$2::integer) e
    `,
      [guilds, events]
    );
    await db.query('ANALYZE analytics_events');
    let calls = 0;
    let loseWriteAck = false;
    let inTransaction = false;
    const pool = {
      async connect() {
        return { ...checkout, query: pool.query };
      },
      async query(sql: string, params: unknown[]) {
        calls++;
        if (delay) await Bun.sleep(delay);
        const result = await db.query(sql, params);
        if (sql.startsWith('BEGIN')) inTransaction = true;
        if (sql === 'COMMIT' || sql === 'ROLLBACK') inTransaction = false;
        if (
          loseWriteAck &&
          !inTransaction &&
          (sql === 'COMMIT' || sql.includes('INSERT INTO guild_cost_summary'))
        ) {
          loseWriteAck = false;
          throw new Error('Synthetic disconnect after PostgreSQL committed the summary');
        }
        return result;
      }
    } as unknown as Pool;
    const job = new CostAggregator(new AdminAdapter(pool));
    const times: number[] = [];
    for (let i = 0; i < 4; i++) {
      calls = 0;
      const start = performance.now();
      await job['aggregateAll']('startup');
      if (i) times.push(performance.now() - start);
    }
    const snapshot = () =>
      db.query(
        `SELECT count(*) AS summaries, md5(jsonb_agg(to_jsonb(s)-'last_updated_at' ORDER BY guild_id)::text) AS fingerprint FROM guild_cost_summary s`
      );
    const result = await snapshot();
    if (Number(result.rows[0].summaries) !== guilds) throw new Error('Unexpected summary count');
    console.info({
      guilds,
      events,
      delay,
      calls,
      medianMs: times.sort((a, b) => a - b)[1],
      ...result.rows[0]
    });
    if (guilds === 100 && !delay) {
      await db.query('TRUNCATE guild_cost_summary');
      loseWriteAck = true;
      calls = 0;
      await job['aggregateAll']('interval');
      const replay = await snapshot();
      if (loseWriteAck || replay.rows[0].fingerprint !== result.rows[0].fingerprint) {
        throw new Error('Lost acknowledgement changed cost accounting');
      }
      console.info('Verified costs after lost acknowledgement', { calls });
    }
  }
  // Prove a failing summary cannot prevent its neighbors from being refreshed.
  await db.query(`TRUNCATE analytics_events, guild_cost_summary;
    ALTER TABLE guild_cost_summary ADD CONSTRAINT reject_bad CHECK (guild_id <> 'bad');
    INSERT INTO analytics_events (guild_id, created_at, input_tokens) VALUES
      ('a',now(),1),('bad',now(),2),('b',now(),3),('a',now()-interval '31 days',99)`);
  const job = new CostAggregator(
    new AdminAdapter({
      query: db.query.bind(db),
      connect: async () => ({ ...checkout, query: db.query.bind(db) })
    } as unknown as Pool)
  );
  await job['aggregateAll']('interval');
  const survivors = await db.query(
    'SELECT guild_id, total_input_tokens FROM guild_cost_summary ORDER BY guild_id'
  );
  if (
    JSON.stringify(survivors.rows) !==
    JSON.stringify([
      { guild_id: 'a', total_input_tokens: '1' },
      { guild_id: 'b', total_input_tokens: '3' }
    ])
  )
    throw new Error('Isolated guild failure or lookback mismatch');
  console.info('Verified independent summaries after expected constraint failure');
} finally {
  await db.end();
}
