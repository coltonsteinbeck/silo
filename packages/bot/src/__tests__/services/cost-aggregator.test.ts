/**
 * Tests for CostAggregator scheduling and aggregation
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { CostAggregator } from '../../services/cost-aggregator';

describe('CostAggregator', () => {
  let pool: { query: ReturnType<typeof mock> };
  let adminDb: any;

  beforeEach(() => {
    pool = {
      query: mock(async () => ({ rows: [{ guild_id: 'g1' }, { guild_id: 'g2' }], rowCount: 2 }))
    };

    adminDb = {
      upsertGuildCostSummaries: mock(async () => {}),
      upsertGuildCostSummary: mock(async () => {}),
      pool
    };
  });

  test('start aggregates immediately and schedules interval', async () => {
    const aggregator = new CostAggregator(adminDb as any);

    aggregator.start(50);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(adminDb.upsertGuildCostSummaries).toHaveBeenCalledWith(['g1', 'g2']);
    expect(adminDb.upsertGuildCostSummary).not.toHaveBeenCalled();
    expect(pool.query).toHaveBeenCalledTimes(1);

    // Ensure interval is set
    expect((aggregator as any).interval).not.toBeNull();

    aggregator.stop();
    expect((aggregator as any).interval).toBeNull();
  });

  test('bounds batches and continues after a dropped connection and a failed individual retry', async () => {
    const rows = Array.from({ length: 201 }, (_, i) => ({ guild_id: String(i) }));
    pool.query.mockResolvedValueOnce({ rows });
    adminDb.upsertGuildCostSummaries.mockRejectedValueOnce(new Error('connection reset'));
    adminDb.upsertGuildCostSummary.mockRejectedValueOnce(new Error('bad row'));
    await new CostAggregator(adminDb)['aggregateAll']('interval');
    const ids = rows.map(row => row.guild_id);
    expect(adminDb.upsertGuildCostSummaries.mock.calls).toEqual([
      [ids.slice(0, 100)],
      [ids.slice(100, 200)]
    ]);
    expect(adminDb.upsertGuildCostSummary.mock.calls).toEqual(
      [...ids.slice(0, 100), '200'].map(id => [id])
    );
  });

  test('an empty period does no summary work', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    await new CostAggregator(adminDb)['aggregateAll']('startup');
    expect(adminDb.upsertGuildCostSummaries).not.toHaveBeenCalled();
    expect(adminDb.upsertGuildCostSummary).not.toHaveBeenCalled();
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
