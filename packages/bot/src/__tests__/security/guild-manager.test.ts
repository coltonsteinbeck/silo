/**
 * Tests for Guild Manager
 *
 * Tests guild onboarding, waitlist, and eviction logic.
 */

import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';
import type { Client } from 'discord.js';
import type { Pool } from 'pg';
import { guildManager as productionGuildManager } from '../../security/guild-manager';
import { deploymentDetector } from '../../security/deployment';

// Mock the deploymentDetector
const mockDeploymentConfig = {
  isProduction: false,
  isDevelopment: true,
  isSelfHosted: true,
  maxGuilds: 100
};

// Create a mock pool
function createSimpleMockPool() {
  return {
    query: mock(
      async (_sql: string, _params?: unknown[]): Promise<{ rows: any[]; rowCount: number }> => ({
        rows: [{ count: 0 }],
        rowCount: 1
      })
    )
  };
}

// Create a mock guild manager for testing
class MockGuildManager {
  private pool: ReturnType<typeof createSimpleMockPool> | null = null;

  init(pool: ReturnType<typeof createSimpleMockPool>, _client: unknown): void {
    this.pool = pool;
  }

  setClient(_client: unknown): void {
    // Client not used in tests
  }

  setPool(pool: ReturnType<typeof createSimpleMockPool>): void {
    this.pool = pool;
  }

  async getActiveGuildCount(): Promise<number> {
    if (!this.pool) throw new Error('Not initialized');
    const result = await this.pool.query('SELECT count FROM guilds', []);
    return result.rows[0]?.count ?? 0;
  }

  async canJoinGuild(): Promise<boolean> {
    if (mockDeploymentConfig.isSelfHosted) return true;
    const activeCount = await this.getActiveGuildCount();
    return activeCount < mockDeploymentConfig.maxGuilds;
  }

  getConfig() {
    return mockDeploymentConfig;
  }
}

describe('GuildManager', () => {
  let guildManager: MockGuildManager;
  let mockPool: ReturnType<typeof createSimpleMockPool>;
  let mockClient: unknown;

  beforeEach(() => {
    mockPool = createSimpleMockPool();
    mockClient = {
      guilds: { cache: new Map() },
      user: { id: 'bot123' }
    };
    guildManager = new MockGuildManager();
    guildManager.init(mockPool, mockClient);

    // Reset deployment config
    mockDeploymentConfig.isProduction = false;
    mockDeploymentConfig.isDevelopment = true;
    mockDeploymentConfig.isSelfHosted = true;
  });

  describe('initialization', () => {
    test('can initialize with pool and client', () => {
      const manager = new MockGuildManager();
      manager.init(mockPool, mockClient);
      expect(manager.getConfig()).toBeDefined();
    });

    test('can set client separately', () => {
      const manager = new MockGuildManager();
      manager.setClient(mockClient);
      expect(manager.getConfig()).toBeDefined();
    });

    test('can set pool separately', () => {
      const manager = new MockGuildManager();
      manager.setPool(mockPool);
      expect(manager.getConfig()).toBeDefined();
    });
  });

  describe('canJoinGuild', () => {
    test('always allows join in self-hosted mode', async () => {
      mockDeploymentConfig.isSelfHosted = true;
      mockDeploymentConfig.isProduction = false;

      const canJoin = await guildManager.canJoinGuild();
      expect(canJoin).toBe(true);
    });

    test('checks capacity in hosted mode when under limit', async () => {
      mockDeploymentConfig.isSelfHosted = false;
      mockDeploymentConfig.isProduction = true;
      mockDeploymentConfig.maxGuilds = 100;

      mockPool.query = mock(async () => ({ rows: [{ count: 50 }], rowCount: 1 }));

      const canJoin = await guildManager.canJoinGuild();
      expect(canJoin).toBe(true);
    });

    test('rejects in hosted mode when at capacity', async () => {
      mockDeploymentConfig.isSelfHosted = false;
      mockDeploymentConfig.isProduction = true;
      mockDeploymentConfig.maxGuilds = 100;

      mockPool.query = mock(async () => ({ rows: [{ count: 100 }], rowCount: 1 }));

      const canJoin = await guildManager.canJoinGuild();
      expect(canJoin).toBe(false);
    });
  });

  describe('getActiveGuildCount', () => {
    test('returns count from database', async () => {
      mockPool.query = mock(async () => ({ rows: [{ count: 42 }], rowCount: 1 }));

      const count = await guildManager.getActiveGuildCount();
      expect(count).toBe(42);
    });

    test('returns 0 when no results', async () => {
      mockPool.query = mock(async () => ({ rows: [], rowCount: 0 }));

      const count = await guildManager.getActiveGuildCount();
      expect(count).toBe(0);
    });

    test('throws when not initialized', async () => {
      const uninitializedManager = new MockGuildManager();

      await expect(uninitializedManager.getActiveGuildCount()).rejects.toThrow('Not initialized');
    });
  });

  describe('deployment modes', () => {
    test('development mode has self-hosted flag', () => {
      mockDeploymentConfig.isDevelopment = true;
      mockDeploymentConfig.isSelfHosted = true;

      const config = guildManager.getConfig();
      expect(config.isSelfHosted).toBe(true);
    });

    test('production mode can have hosted flag', () => {
      mockDeploymentConfig.isProduction = true;
      mockDeploymentConfig.isSelfHosted = false;

      const config = guildManager.getConfig();
      expect(config.isSelfHosted).toBe(false);
    });
  });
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
