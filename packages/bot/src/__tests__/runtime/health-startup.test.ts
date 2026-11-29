import { expect, test } from 'bun:test';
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
