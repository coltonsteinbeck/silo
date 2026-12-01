import { expect, mock, test } from 'bun:test';
import { HealthServer } from '../../health/server';

test('health stays unavailable until validated Discord startup completes', async () => {
  let startupComplete = false;
  const client = { isReady: () => true, ws: { ping: 3 }, guilds: { cache: new Map() } };
  const database = { pool: {}, healthCheck: async () => true };
  const health = new HealthServer(
    client as never,
    database as never,
    0,
    () => true,
    () => startupComplete
  );
  const getHealth = () =>
    (
      health as unknown as {
        getHealthStatus(): Promise<{ status: string; discord: { ready: boolean } }>;
      }
    ).getHealthStatus();
  expect(await getHealth()).toMatchObject({ status: 'unhealthy', discord: { ready: false } });
  startupComplete = true;
  expect(await getHealth()).toMatchObject({ status: 'healthy', discord: { ready: true } });
});

test.each([true, false])(
  'guild-only health alerts query only the configured guild when notifications are %s',
  async enabled => {
    const query = mock(async (_sql: string, _params: string[]) => ({ rows: [] }));
    const client = {
      isReady: () => true,
      guilds: {
        cache: new Map([
          ['other', {}],
          ['test-guild', {}]
        ])
      }
    };
    const health = new HealthServer(
      client as never,
      { pool: { query } } as never,
      0,
      () => true,
      () => true,
      enabled,
      'test-guild'
    );
    await health.notifyShutdown(new AbortController().signal);
    expect(query.mock.calls.map(([, params]) => params)).toEqual(enabled ? [['test-guild']] : []);
  }
);
