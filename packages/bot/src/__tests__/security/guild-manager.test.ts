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
