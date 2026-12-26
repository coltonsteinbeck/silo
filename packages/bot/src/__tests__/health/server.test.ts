import { logger } from '@silo/core';
import { Database } from 'bun:sqlite';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessagePayload, TextChannel, type MessageCreateOptions } from 'discord.js';
import { PostgresAdapter } from '../../database/postgres';
import { networkInterfaces } from 'node:os';
import { describe, expect, mock, spyOn, test } from 'bun:test';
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

  test.each([true, false])(
    'honors the Discord shutdown notification policy: value [case %#]',
    async enabled => {
      const { server, notifyDiscordChannels } = createHealthServer(['healthy'], enabled);
      const signal = new AbortController().signal;
      await server.stop();
      expect(notifyDiscordChannels).not.toHaveBeenCalled();
      await server.notifyShutdown(signal);
      if (enabled) expect(notifyDiscordChannels).toHaveBeenCalledWith('shutdown', signal);
      else expect(notifyDiscordChannels).not.toHaveBeenCalled();
    }
  );

  test('shutdown alerts share a database probe under the notification deadline', async () => {
    const send = mock(async () => {});
    const channel = Object.assign(Object.create(TextChannel.prototype), { send });
    const guild = { channels: { fetch: async () => channel } };
    const client = {
      ws: { ping: 25 },
      isReady: () => true,
      guilds: {
        cache: new Map([
          ['first', guild],
          ['second', guild]
        ])
      }
    };
    const healthCheck = mock(async (signal: AbortSignal) => !signal.aborted);
    const server = new HealthServer(
      client as never,
      { pool: {}, healthCheck } as never,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      AbortSignal.abort()
    );
    spyOn(
      (server as unknown as { adminDb: { getAlertsChannel: (id: string) => Promise<string> } })
        .adminDb,
      'getAlertsChannel'
    ).mockResolvedValue('alerts');
    const deadline = AbortSignal.timeout(2000);
    await server.notifyShutdown(deadline);
    expect(healthCheck.mock.calls).toEqual([[deadline]]);
    expect(send).toHaveBeenCalledTimes(2);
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

test('HTTP health binds to loopback and shares in-flight and recently completed probes', async () => {
  const { server } = createHealthServer(['healthy'], false);
  const result = Promise.withResolvers<ReturnType<typeof buildHealth>>();
  const probe = mock(() => result.promise);
  let leader = true;
  Object.assign(server, {
    getHealthStatus: probe,
    hasLeaderLease: () => leader,
    recordRuntimeResources: () => {},
    healthchecksUrl: null
  });
  let handler: ((req: globalThis.Request) => Promise<Response>) | undefined;
  let hostname: string | undefined;
  const serve = spyOn(Bun, 'serve').mockImplementation(((options: {
    hostname: string;
    fetch: (req: globalThis.Request) => Promise<Response>;
  }) => {
    hostname = options.hostname;
    handler = options.fetch;
    return { port: 3000, stop() {} };
  }) as unknown as typeof Bun.serve);
  const start = Date.now();
  const now = spyOn(Date, 'now').mockReturnValue(start);
  try {
    await server.start();
    expect(
      Object.values(networkInterfaces())
        .flat()
        .some(entry => entry?.internal && entry.address === hostname)
    ).toBe(true);
    const request = (method = 'GET') =>
      handler!(new globalThis.Request('https://health.example/health', { method }));
    expect((await request('POST')).status).toBe(405);
    expect(probe).not.toHaveBeenCalled();
    const first = request();
    now.mockReturnValue(start + 5_000);
    const second = request('HEAD');
    expect(probe).toHaveBeenCalledTimes(1);
    result.resolve(buildHealth('healthy'));
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    await request();
    leader = false;
    const unhealthy = await request();
    expect(unhealthy.status).toBe(503);
    expect(await unhealthy.json()).toMatchObject({
      status: 'unhealthy',
      database: { connected: true },
      leader: { held: false },
      discord: { ready: true }
    });
    leader = true;
    expect(probe).toHaveBeenCalledTimes(1);
    probe.mockResolvedValue(buildHealth('unhealthy'));
    now.mockReturnValue(start + 6_001);
    expect((await request()).status).toBe(503);
    expect(probe).toHaveBeenCalledTimes(2);
  } finally {
    result.resolve(buildHealth('healthy'));
    await server.stop();
    now.mockRestore();
    serve.mockRestore();
  }
});

test.each(['shutdown', 'deadline'])(
  'a stalled health query discards its client on %s and the next probe recovers',
  async mode => {
    const started = Promise.withResolvers<void>();
    const unresponsive = Promise.withResolvers<{ rows: unknown[] }>();
    const stalled = {
      query: () => {
        started.resolve();
        return unresponsive.promise;
      },
      release: mock(() => {})
    };
    const healthy = { query: async () => ({ rows: [{}] }), release: mock(() => {}) };
    const pool = {
      connect: mock().mockResolvedValueOnce(stalled).mockResolvedValueOnce(healthy),
      query: stalled.query
    };
    const adapter = Object.assign(Object.create(PostgresAdapter.prototype), {
      pool
    }) as PostgresAdapter;
    const shutdown = new AbortController();
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      const pending = adapter.healthCheck(mode === 'shutdown' ? shutdown.signal : undefined);
      await started.promise;
      expect(timeout).toHaveBeenCalledWith(2_000);
      expect(stalled.release).not.toHaveBeenCalled();
      if (mode === 'shutdown') shutdown.abort();
      else deadline.abort(new globalThis.DOMException('Health probe expired', 'TimeoutError'));
      expect(await Promise.race([pending, Bun.sleep(100).then(() => 'stalled')])).toBe(false);
      expect(stalled.release).toHaveBeenCalledWith(true);
    } finally {
      timeout.mockRestore();
      unresponsive.resolve({ rows: [] });
    }

    expect(await adapter.healthCheck()).toBe(true);
    expect(healthy.release).toHaveBeenCalledTimes(1);
  }
);

test('a timed-out health pool checkout is returned without ever issuing a late query', async () => {
  const waiting = Promise.withResolvers<unknown>();
  const late = { query: mock(async () => ({ rows: [{}] })), release: mock(() => {}) };
  const pool = { connect: mock(() => waiting.promise), query: mock(() => waiting.promise) };
  const adapter = Object.assign(Object.create(PostgresAdapter.prototype), {
    pool
  }) as PostgresAdapter;
  const control = new AbortController();
  const pending = adapter.healthCheck(control.signal);
  control.abort();
  try {
    expect(await Promise.race([pending, Bun.sleep(100).then(() => 'stalled')])).toBe(false);
  } finally {
    waiting.resolve(late);
  }
  await Promise.resolve();
  expect(late.query).not.toHaveBeenCalled();
  expect(late.release).toHaveBeenCalledTimes(1);
});

describe('Discord recovery delivery', () => {
  function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'silo-health-'));
    const sent: string[] = [];
    const payloads: MessageCreateOptions[] = [];
    const acknowledge = mock(async () => {});
    const state = { ready: true, started: true, held: true, db: true, fail: '' };
    const channels = new Map([
      ['one', 'a'],
      ['two', 'b'],
      ['unset', null]
    ]);
    const guild = {
      channels: {
        fetch: async (id: string) =>
          Object.assign(Object.create(TextChannel.prototype), {
            send: async (options: MessageCreateOptions) => {
              if (state.fail === id) throw new Error('Delivery denied');
              payloads.push(options);
              await acknowledge();
              sent.push(id + ':' + (options.embeds![0] as { title: string }).title.split(': ')[1]);
            }
          })
      }
    };
    const start = (app = 'app', scope?: string) => {
      const client = Object.assign(new EventEmitter(), {
        user: { id: app },
        isReady: () => state.ready,
        ws: { ping: 12 },
        guilds: { cache: new Map([...channels.keys()].map(id => [id, guild])) }
      });
      const db = {
        healthCheck: async () => state.db,
        pool: {
          query: async (_: string, [id]: string[]) => ({
            rows: [{ warning_channel_id: channels.get(id!) }]
          })
        }
      };
      const server = new HealthServer(
        client as never,
        db as never,
        0,
        () => state.held,
        () => state.started,
        true,
        scope,
        undefined,
        directory
      );

      return { client, server };
    };
    return {
      start,
      directory,
      payloads,
      acknowledge,
      sent,
      state,
      channels,
      [Symbol.dispose]() {
        rmSync(directory, { recursive: true, force: true });
      }
    };
  }

  test('a clean start without a shutdown record stays silent across healthy polls', async () => {
    using f = fixture();
    const { server } = f.start();
    await server.watchDiscordRecovery();
    await runDiscordCheck(server);
    expect(f.sent).toEqual([]);
  });

  test('rechecks database readiness between recoveries and preserves the deferred destination', async () => {
    using f = fixture();
    await f.start().server.notifyShutdown(AbortSignal.timeout(2000));
    f.acknowledge.mockImplementationOnce(async () => {
      f.state.db = false;
    });
    await f.start().server.watchDiscordRecovery();
    expect(f.sent.slice(2)).toEqual(['a:Back online']);

    f.state.db = true;
    const { server } = f.start();
    await server.watchDiscordRecovery();
    await runDiscordCheck(server);
    expect(f.sent.slice(2)).toEqual(['a:Back online', 'b:Back online']);
  });

  test('pairs delivered shutdown across restart only after readiness and only for unchanged destinations', async () => {
    using f = fixture();
    await f.start().server.notifyShutdown(AbortSignal.timeout(2000));
    expect(f.sent.sort()).toEqual(['a:Shutting Down', 'b:Shutting Down']);
    await runDiscordCheck(f.start('other').server);
    await runDiscordCheck(f.start('app', 'one').server);
    f.channels.set('two', 'replacement');
    const { server } = f.start();
    for (const key of ['started', 'ready', 'held', 'db'] as const) {
      f.state[key] = false;
      await runDiscordCheck(server);
      f.state[key] = true;
    }
    expect(f.sent).toHaveLength(2);
    await Promise.all([server.watchDiscordRecovery(), runDiscordCheck(server)]);
    f.channels.set('two', 'b');
    await runDiscordCheck(f.start().server);
    expect(f.sent.slice(2)).toEqual(['a:Back online']);
  });

  test('failed down sends do not arm recovery and failed recovery retries only the missing channel', async () => {
    using f = fixture();
    f.state.fail = 'b';
    await f.start().server.notifyShutdown(AbortSignal.timeout(2000));
    f.state.fail = 'a';
    const { server } = f.start();
    await runDiscordCheck(server);
    expect(f.sent).toEqual(['a:Shutting Down']);
    f.state.fail = '';
    await runDiscordCheck(server);
    await runDiscordCheck(server);
    expect(f.sent).toEqual(['a:Shutting Down', 'a:Back online']);
  });

  test('retries partial recovery without repeating successful notices', async () => {
    using f = fixture();
    await f.start().server.notifyShutdown(AbortSignal.timeout(2000));
    f.state.fail = 'b';
    await f.start().server.watchDiscordRecovery();
    expect(f.sent.slice(2)).toEqual(['a:Back online']);
    f.state.fail = '';
    await f.start().server.watchDiscordRecovery();
    expect(f.sent.slice(2)).toEqual(['a:Back online', 'b:Back online']);
  });

  test('reuses enforced nonces after failed cleanup, unique per destination and episode', async () => {
    using f = fixture();
    const down = () => f.start().server.notifyShutdown(AbortSignal.timeout(2000));
    const up = () => f.start().server.watchDiscordRecovery();
    await down();
    const db = new Database(
      join(
        f.directory,
        readdirSync(f.directory).find(n => n.endsWith('.sqlite'))!
      )
    );
    try {
      db.exec(
        "CREATE TRIGGER deny BEFORE DELETE ON pending BEGIN SELECT RAISE(ABORT,'failed cleanup'); END"
      );
      await up();
      db.exec('DROP TRIGGER deny');
    } finally {
      db.close();
    }
    await up();
    await down();
    await up();
    const target = Object.assign(Object.create(TextChannel.prototype), {
      client: { options: { jsonTransformer: (value: unknown) => value } }
    });
    const nonces = f.payloads
      .filter((_, i) => f.sent[i]?.endsWith(':Back online'))
      .map(options => {
        const body = new MessagePayload(target, options).resolveBody().body!;
        expect(options.nonce).toMatch(/^[a-f0-9]{24}$/);
        expect(body).toMatchObject({ enforce_nonce: true, nonce: options.nonce });
        return options.nonce;
      });
    expect(nonces).toHaveLength(6);
    expect(nonces.slice(2, 4)).toEqual(nonces.slice(0, 2));
    expect(new Set(nonces).size).toBe(4);
  });

  test('a late recovery acknowledgment cannot clear a newer shutdown', async () => {
    using f = fixture();
    const start = () => f.start('app', 'one').server;
    await start().notifyShutdown(AbortSignal.timeout(2000));
    const server = start();
    const dispatched = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<void>();
    f.acknowledge.mockImplementationOnce(() => {
      dispatched.resolve();
      return ack.promise;
    });
    const recovery = server.watchDiscordRecovery();
    await dispatched.promise;
    await server.notifyShutdown(AbortSignal.timeout(2000));
    ack.resolve();
    await recovery;
    await start().watchDiscordRecovery();
    expect(f.payloads).toHaveLength(4);
    expect(f.payloads[3]?.nonce).toBeDefined();
    expect(f.payloads[3]?.nonce).not.toBe(f.payloads[1]?.nonce);
  });

  test('retries a failed reconnect lookup without repeating another guild’s recovery', async () => {
    using f = fixture();
    const { server, client } = f.start();
    await f.start().server.notifyShutdown(AbortSignal.timeout(2000));
    f.state.started = false;
    await server.watchDiscordRecovery();
    f.state.started = true;
    const lookup = spyOn(f.channels, 'get').mockImplementationOnce(() => {
      throw new Error('Temporary configuration failure');
    });
    client.emit('shardReconnecting');
    client.emit('shardResume');
    await Bun.sleep(0);
    expect(f.sent.slice(2)).toEqual(['b:Back online']);
    await runDiscordCheck(server);
    await runDiscordCheck(server);
    expect(f.sent.slice(2)).toEqual(['b:Back online', 'a:Back online']);
    expect(lookup.mock.calls.flat()).toEqual(['one', 'two', 'one']);
  });

  test('reports aggregate delivery outcomes without guilds or exception details', async () => {
    using f = fixture();
    f.state.fail = 'b';
    const report = spyOn(logger, 'error').mockImplementation(() => {});
    try {
      await f.start().server.notifyShutdown(AbortSignal.timeout(2000));
      expect(report.mock.calls).toEqual([
        ['Discord health notification results', { status: 'shutdown', acknowledged: 1, failed: 1 }]
      ]);
    } finally {
      report.mockRestore();
    }
  });

  test('six hourly gateway reconnects without an acknowledged down stay silent', async () => {
    using f = fixture();
    const { server, client } = f.start();
    await server.watchDiscordRecovery();
    const start = Date.now();
    const clock = spyOn(Date, 'now');
    try {
      for (let hour = 1; hour <= 6; hour++) {
        clock.mockReturnValue(start + hour * 3_600_000);
        client.emit('shardReconnecting');
        await runDiscordCheck(server);
        client.emit(hour % 2 ? 'shardResume' : 'shardReady');
        client.emit('shardReady');
        await Bun.sleep(0);
        await runDiscordCheck(server);
      }
      expect(f.sent).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  test('resume after a partial outage only recovers the guild that received the alert', async () => {
    using f = fixture();
    const { server, client } = f.start();
    await server.watchDiscordRecovery();
    Object.assign(server, { startTime: Date.now() - 300000 });
    f.state.fail = 'b';
    f.state.db = false;
    for (let i = 0; i < 4; i++) await runDiscordCheck(server);
    client.emit('shardReconnecting');
    f.state.fail = '';
    f.state.db = true;
    client.emit('shardReady');
    await Bun.sleep(0);
    await runDiscordCheck(server);
    expect(f.sent).toEqual(['a:Unhealthy', 'a:Back online']);
  });

  test('a sustained outage recovers once within scope after resume and readiness', async () => {
    using f = fixture();
    const { server, client } = f.start('app', 'one');
    await server.watchDiscordRecovery();
    Object.assign(server, { startTime: Date.now() - 300000 });
    f.state.db = false;
    for (let i = 0; i < 4; i++) await runDiscordCheck(server);
    client.emit('shardReconnecting');
    f.state.db = true;
    await runDiscordCheck(server);
    expect(f.sent).toEqual(['a:Unhealthy']);
    client.emit('shardResume');
    client.emit('shardReady');
    await Bun.sleep(0);
    await runDiscordCheck(server);
    await runDiscordCheck(f.start('app', 'one').server);
    expect(f.sent).toEqual(['a:Unhealthy', 'a:Back online']);
  });
});
