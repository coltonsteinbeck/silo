import { describe, expect, test } from 'bun:test';
import { Client } from 'pg';
import { GuildMember } from 'discord.js';
import { connect, createServer } from 'node:net';
import { AdminAdapter } from '../../database/admin-adapter';
import { AnalyticsCommand } from '../../commands/analytics';

const suite = process.env.RUN_ANALYTICS_DASHBOARD_DB_TESTS === 'true' ? describe : describe.skip;

function disposableTarget(): URL {
  const url = process.env.SILO_REGRESSION_DATABASE_URL;
  if (!url) throw new Error('Disposable database URL required');
  const target = new URL(url);
  if (
    !['postgres:', 'postgresql:'].includes(target.protocol) ||
    target.hostname !== '127.0.0.1' ||
    !target.port ||
    target.search ||
    target.hash ||
    !/^\/silo_regression_[a-f0-9]{32}$/.test(target.pathname)
  ) {
    throw new Error('Expected a loopback disposable database');
  }
  return target;
}

suite('analytics dashboard on disposable PostgreSQL', () => {
  test('returns the generic error after a dropped database connection', async () => {
    const target = disposableTarget();
    let drop = false;
    const proxy = createServer(local => {
      const pg = connect(Number(target.port), '127.0.0.1');
      local.pipe(pg);
      pg.on('error', () => local.destroy());
      local.on('error', () => pg.destroy());
      pg.on('close', () => local.destroy());
      local.on('close', () => pg.destroy());
      pg.on('data', chunk => {
        if (drop) local.destroy();
        else local.write(chunk);
      });
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const proxied = new URL(target);
    proxied.port = String((proxy.address() as { port: number }).port);
    const client = new Client({ connectionString: proxied.href });
    client.on('error', () => {});
    let audits = 0;
    try {
      await client.connect();
      const db = new AdminAdapter({
        query: (sql: string, values: unknown[]) => {
          if (sql.startsWith('WITH events AS MATERIALIZED')) drop = true;
          if (sql.includes('INSERT INTO audit_logs')) audits++;
          return client.query(sql, values);
        }
      } as any);
      const replies: unknown[] = [];
      const interaction = {
        guildId: 'guild',
        member: Object.create(GuildMember.prototype),
        user: { id: 'u1' },
        deferReply: async () => {},
        editReply: async (value: unknown) => {
          replies.push(value);
        },
        options: { getSubcommand: () => 'general', getString: () => '7d' }
      };
      await new AnalyticsCommand(db, { canModerate: async () => true } as any).execute(
        interaction as any
      );
      expect(replies).toEqual([{ content: 'An error occurred while loading analytics.' }]);
      expect(audits).toBe(0);
    } finally {
      await client.end();
      proxy.close();
    }
  });

  test('preserves fields for normal, ambiguous and legacy records and fails on disconnect', async () => {
    const client = new Client({ connectionString: disposableTarget().href });
    await client.connect();
    let fullReads = 0;
    const db = new AdminAdapter({
      query: (sql: string, values: unknown[]) => {
        if (sql.startsWith('SELECT * FROM analytics_events')) fullReads++;
        return client.query(sql, values);
      }
    } as any);
    const baseline = Object.create(db) as AdminAdapter;
    baseline.getDashboardCommandStats = async () => null;
    const invoke = async (adapter: AdminAdapter) => {
      let reply: any;
      const interaction = {
        guildId: 'guild',
        member: Object.create(GuildMember.prototype),
        user: { id: 'u1' },
        deferReply: async () => {},
        editReply: async (value: any) => {
          reply = value;
        },
        options: { getSubcommand: () => 'general', getString: () => '7d' }
      };
      await new AnalyticsCommand(adapter, { canModerate: async () => true } as any).execute(
        interaction as any
      );
      return reply;
    };
    try {
      await client.query(`CREATE TEMP TABLE analytics_events (
        id uuid DEFAULT gen_random_uuid(), guild_id text, user_id text, event_type text, command text,
        provider text, model text, tokens_used int, input_tokens int, output_tokens int,
        duration_ms int, estimated_cost_usd numeric(10,6), response_time_ms int, success boolean,
        metadata jsonb DEFAULT '{}', created_at timestamptz DEFAULT now());
        CREATE TEMP TABLE response_feedback(guild_id text, feedback_type text, created_at timestamptz);
        CREATE TEMP TABLE audit_logs(id bigserial,guild_id text,user_id text,action text,target_id text,details jsonb,created_at timestamptz default now());
        INSERT INTO response_feedback VALUES ('guild','positive',now()),('guild','negative',now());`);
      const cases = [
        { name: 'no commands', legacy: '', tied: false, fallback: false },
        { name: 'normal', legacy: '', tied: false, fallback: false },
        { name: 'equal latest timestamps at cutoff', legacy: '', tied: true, fallback: true },
        { name: 'legacy provider', legacy: "provider='openai'", tied: false, fallback: true },
        { name: 'legacy tokens', legacy: 'tokens_used=37', tied: false, fallback: true },
        {
          name: 'legacy rounding',
          legacy: 'estimated_cost_usd=0.000050',
          tied: false,
          fallback: true
        }
      ];
      for (const fixture of cases) {
        await client.query('TRUNCATE analytics_events');
        if (fixture.name !== 'no commands')
          await client.query(
            `INSERT INTO analytics_events(guild_id,user_id,event_type,command,provider,tokens_used,response_time_ms,success,created_at)
          SELECT 'guild','u1','command_used','cmd'||i,NULL,0,CASE WHEN i=2 THEN NULL ELSE i-1 END,i%2=0,
                 now() - (CASE WHEN $1 AND i IN (5,6) THEN 5 ELSE i END)*interval '1 second'
          FROM generate_series(1,8) i`,
            [fixture.tied]
          );
        await client.query(`INSERT INTO analytics_events(guild_id,user_id,event_type,command,provider,tokens_used,estimated_cost_usd,created_at)
          VALUES ('guild','u1','provider_usage','draw','openai',100,0.001,now()), ('other','u1','command_used','foreign','x',1,1,now()),
                 ('guild','u1','command_used','',NULL,0,NULL,now())`);
        if (fixture.legacy)
          await client.query(`UPDATE analytics_events SET ${fixture.legacy} WHERE command='cmd1'`);
        if (fixture.name === 'legacy provider')
          await client.query(
            "UPDATE analytics_events SET provider='anthropic' WHERE command='cmd2'"
          );
        const expected = await invoke(baseline);
        fullReads = 0;
        const actual = await invoke(db);
        expect(actual.embeds[0].toJSON().fields).toEqual(expected.embeds[0].toJSON().fields);
        expect(fullReads).toBe(fixture.fallback ? 1 : 0);
      }
    } finally {
      await client.end();
    }
    const reply = await invoke(db);
    expect(reply).toEqual({ content: 'An error occurred while loading analytics.' });
  });
});
