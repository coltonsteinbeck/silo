/**
 * Tests for CostAggregator scheduling and aggregation
 */

import { describe, test, expect, beforeEach, mock, spyOn } from 'bun:test';
import { logger } from '@silo/core';
import { AdminAdapter } from '../../database/admin-adapter';
import type { Pool } from 'pg';
import { EventEmitter } from 'node:events';
import { CostAggregator } from '../../services/cost-aggregator';

describe('CostAggregator', () => {
  let pool: { query: ReturnType<typeof mock> };
  let adminDb: any;

  beforeEach(() => {
    pool = {
      query: mock(async () => ({ rows: [{ guild_id: 'g1' }, { guild_id: 'g2' }], rowCount: 2 }))
    };

    adminDb = {
      refreshGuildCostSummaries: mock(async () => {}),
      pool
    };
  });

  test('start aggregates immediately and schedules interval', async () => {
    const aggregator = new CostAggregator(adminDb as any);

    aggregator.start(50);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(adminDb.refreshGuildCostSummaries).toHaveBeenCalledWith(['g1', 'g2']);
    expect(pool.query).toHaveBeenCalledTimes(1);

    // Ensure interval is set
    expect((aggregator as any).interval).not.toBeNull();

    aggregator.stop();
    expect((aggregator as any).interval).toBeNull();
  });

  test('bounds batches and continues after a dropped connection and a failed individual retry', async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({ guild_id: String(i) }));
    pool.query.mockResolvedValueOnce({ rows });
    adminDb.refreshGuildCostSummaries.mockRejectedValueOnce(new Error('connection reset'));
    adminDb.refreshGuildCostSummaries.mockRejectedValueOnce(new Error('bad row'));
    await new CostAggregator(adminDb)['aggregateAll']('interval');
    const ids = rows.map(row => row.guild_id);
    expect(adminDb.refreshGuildCostSummaries.mock.calls).toEqual([
      [ids.slice(0, 25)],
      ...ids.slice(0, 25).map(id => [[id]]),
      [ids.slice(25, 50)],
      [['50']]
    ]);
  });

  test('bounds failed pool acquisitions across all guilds and recovers next tick', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ guild_id: String(i) }));
    pool.query.mockResolvedValueOnce({ rows });
    const client = Object.assign(new EventEmitter(), {
      query: mock(async (sql: string) =>
        sql.includes('analytics_events')
          ? { rows: [{ guild_id: 'g1' }, { guild_id: 'g2' }] }
          : { rowCount: 2 }
      ),
      release: mock(() => {})
    });
    const connect = mock(async () => client);
    for (let attempt = 0; attempt < 3; attempt++) {
      connect.mockRejectedValueOnce(new Error('private connection details'));
    }
    const admin = new AdminAdapter({ ...pool, connect } as unknown as Pool);
    const job = new CostAggregator(admin);
    await expect(job['aggregateAll']('startup')).rejects.toThrow(
      'Cost summary refresh could not acquire a database connection after two attempts'
    );
    expect(connect).toHaveBeenCalledTimes(2);
    expect(client.query).not.toHaveBeenCalled();
    await job['aggregateAll']('interval');
    expect(connect).toHaveBeenCalledTimes(4);
    expect(client.query).toHaveBeenLastCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalledWith(false);
    expect(client.listenerCount('error')).toBe(0);
  });

  test('reports exact failure and recovery counts without exposing rejected summary data', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      adminDb.refreshGuildCostSummaries.mockRejectedValueOnce(new Error('private batch'));
      adminDb.refreshGuildCostSummaries.mockRejectedValueOnce(new Error('private row'));
      await new CostAggregator(adminDb)['aggregateAll']('interval');
      expect(warn.mock.calls).toEqual([
        [
          'Cost aggregation encountered failures',
          {
            status: 'incomplete',
            trigger: 'interval',
            guildCount: 2,
            succeededGuilds: 1,
            failedGuildCount: 1,
            retriedGuildCount: 2
          }
        ]
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test('skips overlapping ticks and resumes after a failed run', async () => {
    const blocked = Promise.withResolvers<{ rows: [] }>();
    pool.query.mockReturnValueOnce(blocked.promise);
    const aggregator = new CostAggregator(adminDb);
    const startup = aggregator['run']('startup');
    await aggregator['run']('interval');
    expect(pool.query).toHaveBeenCalledTimes(1);
    blocked.reject(new Error('synthetic disconnect'));
    await startup;
    await aggregator['run']('interval');
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(adminDb.refreshGuildCostSummaries).toHaveBeenCalledTimes(1);
  });

  test('an empty period does no summary work', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    await new CostAggregator(adminDb)['aggregateAll']('startup');
    expect(adminDb.refreshGuildCostSummaries).not.toHaveBeenCalled();
  });

  test('start is idempotent and does not double schedule', async () => {
    const aggregator = new CostAggregator(adminDb as any);

    aggregator.start(1000);
    const firstInterval = (aggregator as any).interval;

    aggregator.start(1000);
    const secondInterval = (aggregator as any).interval;

    expect(firstInterval).toBe(secondInterval);

    aggregator.stop();
  });
});
