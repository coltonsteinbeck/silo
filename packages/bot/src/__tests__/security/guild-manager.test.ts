import { test, expect, mock, spyOn } from 'bun:test';
import type { Client } from 'discord.js';
import type { Pool } from 'pg';
import { guildManager as productionGuildManager } from '../../security/guild-manager';
import { deploymentDetector } from '../../security/deployment';

test('active count reads the database used by production admission', async () => {
  const manager = new (
    productionGuildManager.constructor as new () => typeof productionGuildManager
  )();
  const query = mock(async () => ({ rows: [{ count: 42 }] }));
  manager.init({ query } as unknown as Pool, {} as Client);
  expect(await manager.getActiveGuildCount()).toBe(42);
  expect(query.mock.calls).toHaveLength(1);
});

test('passive ingress stays read-only while eligible command ingress can reactivate', async () => {
  const manager = new (
    productionGuildManager.constructor as new () => typeof productionGuildManager
  )();
  const config = spyOn(deploymentDetector, 'getConfig').mockReturnValue({
    ...deploymentDetector.getConfig(),
    isSelfHosted: false,
    isHosted: true,
    maxGuilds: 1
  });
  const query = mock(async () => ({ rows: [{ active: false, inactive: true }] }));
  const release = mock(() => {});
  const transaction = mock(async (sql: string, _values?: unknown[]) => ({
    rows: [],
    rowCount: sql.includes('UPDATE guild_registry') ? 1 : 0
  }));
  const connect = mock(async () => ({ query: transaction, release }));
  manager.init({ query, connect } as unknown as Pool, {} as Client);
  try {
    expect(await manager.admitsGuild('inactive')).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(await manager.admitsGuild('inactive', { reactivateInactive: true })).toBe(true);
    expect(transaction.mock.calls.map(([sql]) => sql.trim().split(/\s+/, 1)[0])).toEqual([
      'BEGIN',
      'SELECT',
      'UPDATE',
      'COMMIT'
    ]);
    expect(transaction.mock.calls[1]?.[0]).toContain('pg_advisory_xact_lock');
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    config.mockRestore();
  }
});

test.each([false, true])('startup writes only the validated scope (aborted %s)', async aborted => {
  const manager = new (
    productionGuildManager.constructor as new () => typeof productionGuildManager
  )();
  const controller = new AbortController();
  const read = Promise.withResolvers<{ rows: []; rowCount: 0 }>();
  const query = mock(async (sql: string, _values?: unknown[]) =>
    sql.trim().startsWith('SELECT') ? read.promise : { rows: [], rowCount: 1 }
  );
  const cache = new Map([['permitted-guild', { id: 'permitted-guild', name: 'Permitted' }]]);
  const channel = spyOn(manager, 'findWarningChannel').mockResolvedValue(null);
  manager.init(
    { query, connect: async () => ({ query, release() {} }) } as unknown as Pool,
    { guilds: { cache } } as unknown as Client
  );
  try {
    const pending = manager.ensureGuildsRegistered(['permitted-guild'], controller.signal);
    cache.set('new-guild', { id: 'new-guild', name: 'New' });
    if (aborted) controller.abort();
    read.resolve({ rows: [], rowCount: 0 });
    expect((await pending).synced).toBe(aborted ? 0 : 1);
    expect(
      query.mock.calls.filter(([sql]) => sql.includes('INSERT')).map(([, params]) => params?.[0])
    ).toEqual(aborted ? [] : ['permitted-guild']);
  } finally {
    channel.mockRestore();
  }
});

function startupFixture(size: number, query: Pool['query'] | ReturnType<typeof mock>) {
  const manager = new (
    productionGuildManager.constructor as new () => typeof productionGuildManager
  )();
  const cache = new Map(
    Array.from({ length: size }, (_, index) => {
      const id = String(index);
      return [id, { id, name: id }] as const;
    })
  );
  manager.init({ query } as unknown as Pool, { guilds: { cache } } as unknown as Client);
  const register = spyOn(manager, 'registerGuild').mockResolvedValue(true);
  spyOn(manager, 'findWarningChannel').mockResolvedValue(null);
  return { manager, cache, register };
}

test('startup limits each registry lookup to 100 and skips existing inactive guilds too', async () => {
  const query = mock(async (sql: string, [ids]: [string[]]) => {
    expect(sql).toBe('SELECT guild_id FROM guild_registry WHERE guild_id = ANY($1::text[])');
    return { rows: ids.map(guild_id => ({ guild_id, is_active: false })) };
  });
  const { manager, register } = startupFixture(205, query);
  expect(await manager.ensureGuildsRegistered()).toEqual({ synced: 0, skipped: 205 });
  expect(query.mock.calls.map(([, [ids]]) => ids.length)).toEqual([100, 100, 5]);
  expect(register).not.toHaveBeenCalled();
});

test('startup rechecks missing guilds before any admission and ignores out-of-scope joins', async () => {
  const query = mock(async (_sql: string, [id]: [string | string[]]) => {
    if (Array.isArray(id)) return { rows: [{ guild_id: '0' }] };
    return { rows: id === '1' ? [{ guild_id: id }] : [] };
  });
  const { manager, cache, register } = startupFixture(4, query);
  const sync = manager.ensureGuildsRegistered(['0', '1', '2']);
  cache.set('4', { id: '4', name: '4' });
  expect(await sync).toEqual({ synced: 1, skipped: 2 });
  expect(query.mock.calls.map(([, [id]]) => id)).toEqual([['0', '1', '2'], '1', '2']);
  expect(register.mock.calls.map(([info]) => info.guildId)).toEqual(['2']);
});

test('a failed batch falls back once per guild and never registers failed lookups', async () => {
  const query = mock(async (_sql: string, [id]: [string | string[]]) => {
    if (Array.isArray(id) || id === '1') throw new Error('connection reset');
    return { rows: [{ guild_id: id }] };
  });
  const { manager, register } = startupFixture(3, query);
  expect(await manager.ensureGuildsRegistered()).toEqual({ synced: 0, skipped: 3 });
  expect(query.mock.calls.map(([, [id]]) => id)).toEqual([['0', '1', '2'], '0', '1', '2']);
  expect(register).not.toHaveBeenCalled();
});

test('shutdown during the first registry lookup prevents later batches and registrations', async () => {
  const controller = new AbortController();
  const query = mock(async () => ({ rows: [] }));
  const { manager, register } = startupFixture(205, query);
  const pending = manager.ensureGuildsRegistered(undefined, controller.signal);
  controller.abort();
  expect(await pending).toEqual({ synced: 0, skipped: 0 });
  expect(query).toHaveBeenCalledTimes(1);
  expect(register).not.toHaveBeenCalled();
});

test('departures during a batch cannot register stale cached guilds', async () => {
  const query = mock(async () => ({ rows: [] }));
  const { manager, cache, register } = startupFixture(2, query);
  const pending = manager.ensureGuildsRegistered();
  cache.clear();
  await pending;
  expect(query).toHaveBeenCalledTimes(1);
  expect(register).not.toHaveBeenCalled();
});
