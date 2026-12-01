import { describe, expect, mock, test } from 'bun:test';
import { HealthServer } from '../../health/server';

function buildHealth(status: 'healthy' | 'unhealthy') {
  return {
    status,
    timestamp: new Date().toISOString(),
    uptime: 300,
    discord: {
      ready: status === 'healthy',
      ping: status === 'healthy' ? 25 : -1,
      guilds: 1
    },
    database: {
      connected: status === 'healthy',
      responseTime: status === 'healthy' ? 10 : undefined
    }
  };
}

function createHealthServer(
  statuses: Array<'healthy' | 'unhealthy'>,
  discordNotificationsEnabled = true,
  shutdownSignal?: AbortSignal
) {
  let index = 0;
  const client = {
    isReady: () => true,
    guilds: { cache: new Map() },
    ws: { ping: 25 }
  };
  const db = {
    pool: {},
    healthCheck: async () => true
  };
  const server = new HealthServer(
    client as never,
    db as never,
    undefined,
    undefined,
    undefined,
    discordNotificationsEnabled,
    undefined,
    shutdownSignal
  );
  const notifyDiscordChannels = mock(async () => {});

  (server as unknown as { startTime: number }).startTime = Date.now() - 5 * 60_000;
  (
    server as unknown as { notifyDiscordChannels: typeof notifyDiscordChannels }
  ).notifyDiscordChannels = notifyDiscordChannels;
  (
    server as unknown as { getHealthStatus: () => Promise<ReturnType<typeof buildHealth>> }
  ).getHealthStatus = async () => {
    const status = statuses[Math.min(index, statuses.length - 1)] || 'healthy';
    index += 1;
    return buildHealth(status);
  };

  return { server, notifyDiscordChannels };
}

async function runDiscordCheck(server: HealthServer): Promise<void> {
  await (
    server as unknown as { runDiscordHealthNotificationCheck: () => Promise<void> }
  ).runDiscordHealthNotificationCheck();
}

describe('HealthServer Discord health notifications', () => {
  test('samples Discord after the database probe completes', async () => {
    let started = false;
    const client = { isReady: () => true, ws: { ping: 25 }, guilds: { cache: new Map() } };
    const db = {
      pool: {},
      healthCheck: async () => {
        started = true;
        return true;
      }
    };
    const server = new HealthServer(
      client as never,
      db as never,
      3000,
      () => true,
      () => started
    );
    const status = await (
      server as unknown as { getHealthStatus: () => Promise<unknown> }
    ).getHealthStatus();
    expect(status).toMatchObject({ status: 'healthy', discord: { ready: true, ping: 25 } });
  });

  test('health requires a held runtime lease in addition to Discord and database readiness', async () => {
    let held = true;
    const client = { isReady: () => true, ws: { ping: 25 }, guilds: { cache: new Map() } };
    const db = { pool: {}, healthCheck: async () => true };
    const server = new HealthServer(client as never, db as never, 3000, () => held);
    const status = () =>
      (
        server as unknown as {
          getHealthStatus: () => Promise<{
            status: string;
            leader: { held: boolean };
            database: { connected: boolean };
          }>;
        }
      ).getHealthStatus();
    expect(await status()).toMatchObject({ status: 'healthy', leader: { held: true } });
    held = false;
    expect(await status()).toMatchObject({
      status: 'unhealthy',
      leader: { held: false },
      database: { connected: true }
    });
  });

  test('does not notify routine healthy checks', async () => {
    const { server, notifyDiscordChannels } = createHealthServer(['healthy']);

    await runDiscordCheck(server);

    expect(notifyDiscordChannels).not.toHaveBeenCalled();
  });

  test('suppresses transient unhealthy checks before threshold', async () => {
    const { server, notifyDiscordChannels } = createHealthServer(['unhealthy', 'unhealthy']);

    await runDiscordCheck(server);
    await runDiscordCheck(server);

    expect(notifyDiscordChannels).not.toHaveBeenCalled();
  });

  test('notifies once for sustained outage and suppresses duplicates', async () => {
    const { server, notifyDiscordChannels } = createHealthServer([
      'unhealthy',
      'unhealthy',
      'unhealthy',
      'unhealthy'
    ]);

    await runDiscordCheck(server);
    await runDiscordCheck(server);
    await runDiscordCheck(server);
    await runDiscordCheck(server);

    expect(notifyDiscordChannels).toHaveBeenCalledTimes(1);
    expect(notifyDiscordChannels).toHaveBeenCalledWith('unhealthy', undefined);
  });

  test('notifies recovery only after an outage alert was sent', async () => {
    const { server, notifyDiscordChannels } = createHealthServer([
      'unhealthy',
      'unhealthy',
      'healthy',
      'unhealthy',
      'unhealthy',
      'unhealthy',
      'healthy'
    ]);

    await runDiscordCheck(server);
    await runDiscordCheck(server);
    await runDiscordCheck(server);
    expect(notifyDiscordChannels).not.toHaveBeenCalled();

    await runDiscordCheck(server);
    await runDiscordCheck(server);
    await runDiscordCheck(server);
    await runDiscordCheck(server);

    expect(notifyDiscordChannels).toHaveBeenCalledTimes(2);
    expect(notifyDiscordChannels).toHaveBeenNthCalledWith(1, 'unhealthy', undefined);
    expect(notifyDiscordChannels).toHaveBeenNthCalledWith(2, 'healthy', undefined);
  });

  test('suppresses an in-flight outage check when shutdown begins', async () => {
    const shutdown = new AbortController();
    const { server, notifyDiscordChannels } = createHealthServer(
      ['unhealthy', 'unhealthy'],
      true,
      shutdown.signal
    );
    await runDiscordCheck(server);
    await runDiscordCheck(server);

    const probe = Promise.withResolvers<ReturnType<typeof buildHealth>>();
    const probeStarted = Promise.withResolvers<void>();
    const state = server as unknown as {
      getHealthStatus: () => Promise<ReturnType<typeof buildHealth>>;
      discordConsecutiveUnhealthyChecks: number;
    };
    state.getHealthStatus = () => {
      probeStarted.resolve();
      return probe.promise;
    };
    const checking = runDiscordCheck(server);
    await probeStarted.promise;
    shutdown.abort();
    probe.resolve(buildHealth('unhealthy'));
    await checking;

    expect(state.discordConsecutiveUnhealthyChecks).toBe(2);
    expect(notifyDiscordChannels).not.toHaveBeenCalled();
  });

  test('does not fetch or send a periodic alert after shutdown interrupts its channel lookup', async () => {
    const shutdown = new AbortController();
    const channelLookup = Promise.withResolvers<string>();
    const lookupStarted = Promise.withResolvers<void>();
    const fetch = mock(async () => null);
    const client = {
      isReady: () => true,
      guilds: { cache: new Map([['guild', { channels: { fetch } }]]) }
    };
    const server = new HealthServer(client as never, { pool: {} } as never);
    const methods = server as unknown as {
      adminDb: { getAlertsChannel: () => Promise<string> };
      notifyDiscordChannels: (status: 'unhealthy', signal: AbortSignal) => Promise<void>;
    };
    methods.adminDb.getAlertsChannel = () => {
      lookupStarted.resolve();
      return channelLookup.promise;
    };

    const notifying = methods.notifyDiscordChannels('unhealthy', shutdown.signal);
    await lookupStarted.promise;
    shutdown.abort();
    channelLookup.resolve('alerts');
    await notifying;

    expect(fetch).not.toHaveBeenCalled();
  });

  test.each([true, false])('honors the Discord shutdown notification policy: %s', async enabled => {
    const { server, notifyDiscordChannels } = createHealthServer(['healthy'], enabled);
    const signal = new AbortController().signal;
    await server.stop();
    expect(notifyDiscordChannels).not.toHaveBeenCalled();
    await server.notifyShutdown(signal);
    if (enabled) expect(notifyDiscordChannels).toHaveBeenCalledWith('shutdown', signal);
    else expect(notifyDiscordChannels).not.toHaveBeenCalled();
  });

  test('starts a second guild notification while the first lookup is slow', async () => {
    const shutdown = new AbortController();
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<void>();
    const client = {
      isReady: () => true,
      guilds: {
        cache: new Map([
          ['slow', {}],
          ['fast', {}]
        ])
      }
    };
    const server = new HealthServer(client as never, { pool: {} } as never);
    const state = server as unknown as {
      adminDb: { getAlertsChannel: (guild: string) => Promise<string | null> };
    };
    state.adminDb.getAlertsChannel = guild => {
      if (guild === 'slow') return first.promise;
      second.resolve();
      return Promise.resolve(null);
    };
    const notifying = server.notifyShutdown(shutdown.signal);
    try {
      await Promise.race([
        second.promise,
        Bun.sleep(200).then(() => {
          throw new Error('Second guild was not attempted');
        })
      ]);
    } finally {
      shutdown.abort();
      first.resolve('alerts');
      await notifying;
    }
  });
});
