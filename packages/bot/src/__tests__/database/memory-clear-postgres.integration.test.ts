import { describe, expect, test } from 'bun:test';
import { connect, createServer } from 'node:net';
import { Client } from 'pg';
import { PostgresAdapter } from '../../database/postgres';
import { ClearMemoryCommand } from '../../commands/memory/clear';

const suite = process.env.RUN_MEMORY_CLEAR_DB_TESTS === 'true' ? describe : describe.skip;

function target(): URL {
  const value = process.env.SILO_REGRESSION_DATABASE_URL;
  if (!value) throw new Error('Disposable PostgreSQL URL required');
  const url = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.search ||
    url.hash ||
    !/^\/silo_regression_[a-f0-9]{32}$/.test(url.pathname)
  ) {
    throw new Error('Expected loopback disposable PostgreSQL');
  }
  return url;
}

function adapter(client: Client): PostgresAdapter {
  const db = Object.create(PostgresAdapter.prototype) as PostgresAdapter;
  Object.assign(db, { pool: client });
  return db;
}

function interaction(scope: string) {
  const replies: string[] = [];
  return {
    replies,
    guildId: 'guild-a',
    guild: { members: { fetch: async () => ({}) } },
    user: { id: 'user-a' },
    options: {
      getString: (name: string) =>
        ({ scope, id: null, type: 'preference' })[name as 'scope' | 'id' | 'type']
    },
    deferReply: async () => {},
    editReply: async (value: string) => {
      replies.push(value);
    }
  };
}

suite('scoped memory clear on disposable PostgreSQL', () => {
  test('clears all eligible rows, preserving scope, type and expiry, and rolls back failure', async () => {
    const client = new Client({ connectionString: target().href });
    await client.connect();
    const db = adapter(client);
    try {
      await client.query(`CREATE TEMP TABLE user_memory(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id text,context_type text,memory_content text,expires_at timestamptz);
        CREATE TEMP TABLE server_memory(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),server_id text,context_type text,memory_content text,expires_at timestamptz);`);
      await expect(db.deleteUserMemoriesByType('', 'preference')).rejects.toThrow();
      await expect(db.deleteUserMemoriesByType('user-a', '')).rejects.toThrow();
      await expect(db.deleteServerMemoriesByType('', 'preference')).rejects.toThrow();
      await expect(db.deleteServerMemoriesByType('guild-a', '')).rejects.toThrow();
      await client.query('BEGIN');
      await client.query(`INSERT INTO user_memory(user_id,context_type,memory_content,expires_at)
        SELECT 'user-a','preference','valid',now()+interval '1 hour' FROM generate_series(1,51);
        INSERT INTO user_memory(user_id,context_type,memory_content,expires_at) VALUES
        ('user-a','preference','expired',now()-interval '1 second'),('user-a','preference','boundary',now()),
        ('user-a','preference','null-expiry',null),('user-a','other','other-type',now()+interval '1 hour'),
        ('user-b','preference','other-user',now()+interval '1 hour');
        INSERT INTO server_memory(server_id,context_type,memory_content,expires_at)
        SELECT 'guild-a','preference','valid',null FROM generate_series(1,200);
        INSERT INTO server_memory(server_id,context_type,memory_content,expires_at) VALUES
        ('guild-a','preference','future',now()+interval '1 hour'),('guild-a','preference','expired',now()-interval '1 second'),
        ('guild-a','preference','boundary',now()),('guild-a','other','other-type',null),('guild-b','preference','other-guild',null);`);
      const user = interaction('user');
      await new ClearMemoryCommand(db, {} as any).execute(user as any);
      expect(user.replies).toEqual(['Deleted 51 preference memories.']);
      const userRows = await client.query(
        'SELECT memory_content FROM user_memory ORDER BY memory_content'
      );
      expect(userRows.rows.map(row => row.memory_content)).toEqual([
        'boundary',
        'expired',
        'null-expiry',
        'other-type',
        'other-user'
      ]);
      const server = interaction('server');
      await new ClearMemoryCommand(db, { canModerate: async () => true } as any).execute(
        server as any
      );
      expect(server.replies).toEqual(['Deleted 201 server preference memories.']);
      const serverRows = await client.query(
        'SELECT memory_content FROM server_memory ORDER BY memory_content'
      );
      expect(serverRows.rows.map(row => row.memory_content)).toEqual([
        'boundary',
        'expired',
        'other-guild',
        'other-type'
      ]);
      expect(await db.deleteUserMemoriesByType('user-a', 'preference')).toBe(0);
      expect(await db.deleteServerMemoriesByType('guild-a', 'preference')).toBe(0);

      await client.query(`INSERT INTO user_memory(user_id,context_type,memory_content,expires_at) VALUES
        ('user-a','preference','valid',now()+interval '1 hour'),('user-a','preference','reject',now()+interval '1 hour');
        CREATE FUNCTION pg_temp.reject_memory_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF OLD.memory_content = 'reject' THEN RAISE EXCEPTION 'test rejection'; END IF; RETURN OLD; END $$;
        CREATE TRIGGER reject_memory_delete BEFORE DELETE ON user_memory FOR EACH ROW EXECUTE FUNCTION pg_temp.reject_memory_delete();
        SAVEPOINT before_failure`);
      const failed = interaction('user');
      await expect(new ClearMemoryCommand(db, {} as any).execute(failed as any)).rejects.toThrow(
        'Memory clear outcome could not be confirmed'
      );
      expect(failed.replies).toEqual([]);
      await client.query('ROLLBACK TO SAVEPOINT before_failure');
      const intact = await client.query(
        "SELECT count(*)::int AS count FROM user_memory WHERE user_id='user-a' AND context_type='preference' AND expires_at > now()"
      );
      expect(intact.rows[0].count).toBe(2);
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  });

  test('does not retry or report success after the database connection drops', async () => {
    const url = target();
    let drop = false,
      writes = 0;
    const proxy = createServer(local => {
      const pg = connect(Number(url.port), '127.0.0.1');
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
    const proxied = new URL(url);
    proxied.port = String((proxy.address() as { port: number }).port);
    const client = new Client({ connectionString: proxied.href });
    client.on('error', () => {});
    try {
      await client.connect();
      await client.query(
        "CREATE TEMP TABLE user_memory(user_id text,context_type text,expires_at timestamptz); INSERT INTO user_memory VALUES ('user-a','preference',now()+interval '1 hour')"
      );
      const db = adapter(client);
      Object.assign(db, {
        pool: {
          query: (sql: string, values: unknown[]) => {
            writes++;
            drop = true;
            return client.query(sql, values);
          }
        }
      });
      const request = interaction('user');
      await expect(new ClearMemoryCommand(db, {} as any).execute(request as any)).rejects.toThrow();
      expect(writes).toBe(1);
      expect(request.replies).toEqual([]);
    } finally {
      await client.end();
      proxy.close();
    }
  });
});
