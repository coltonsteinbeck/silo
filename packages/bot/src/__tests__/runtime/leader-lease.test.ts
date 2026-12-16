import { afterEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { RuntimeLeaderLease } from '../../runtime/leader-lease';
import { retryDatabaseStartup } from '../../runtime/startup-database-retry';

const leases: RuntimeLeaderLease[] = [];
afterEach(async () => {
  await Promise.all(leases.splice(0).map(lease => lease.release()));
});

function harness(acquired = true) {
  const client = Object.assign(new EventEmitter(), {
    connect: mock(async () => {}),
    query: mock(async (_query: unknown) => ({ rows: [{ acquired, held: true }] })),
    end: mock(async () => {})
  });
  const onLost = mock((_loss: { reason: string; confirmation_age_ms: number }) => {});
  const acquire = async (identity = 'application-one') => {
    const lease = await RuntimeLeaderLease.acquire(client as never, identity, onLost);
    leases.push(lease);
    return lease;
  };
  return { client, onLost, acquire };
}

describe('runtime leader lease', () => {
  test('acquires once and checks session ownership without reacquiring a reentrant lock', async () => {
    const { client, acquire } = harness();
    const lease = await acquire();
    expect(lease.isHeld()).toBe(true);
    expect(await lease.verify()).toBe(true);
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls[0]?.[0]).toMatchObject({
      text: "SET idle_session_timeout = '30s'",
      query_timeout: 5000
    });
    expect(client.query.mock.calls[1]?.[0]).toMatchObject({
      text: 'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
      query_timeout: 5000
    });
    expect(client.query.mock.calls[2]?.[0]).toMatchObject({
      text: expect.stringContaining('pid = pg_backend_pid()'),
      query_timeout: 5000
    });
  });

  test('refuses contention and closes the unowned session', async () => {
    const { client, acquire, onLost } = harness(false);
    await expect(acquire()).rejects.toThrow('Runtime leader lease unavailable');
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(onLost).not.toHaveBeenCalled();
  });

  test('connect failure closes the session and preserves the startup error', async () => {
    const { client, acquire } = harness();
    client.connect.mockImplementationOnce(async () => {
      throw new Error('connection unavailable');
    });
    await expect(acquire()).rejects.toThrow('connection unavailable');
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  test('startup outlasts the restart budget and opens a fresh session on every attempt', async () => {
    const failed = Array.from({ length: 11 }, () => harness().client);
    const { client, onLost } = harness();
    const wait = mock(async (_delayMs: number) => {});
    const onRetry = mock((_reason: string, _delayMs: number) => {});
    for (const attempt of failed) {
      attempt.connect.mockImplementationOnce(async () => {
        throw Object.assign(new Error('DNS unavailable'), { code: 'EAI_AGAIN' });
      });
    }
    const lease = await retryDatabaseStartup(
      () =>
        RuntimeLeaderLease.acquire(
          (failed[wait.mock.calls.length] ?? client) as never,
          'application-one',
          onLost
        ),
      onRetry,
      wait
    );
    leases.push(lease);
    expect(lease.isHeld()).toBe(true);
    expect(failed.every(attempt => attempt.end.mock.calls.length === 1)).toBe(true);
    expect(wait.mock.calls.flat()).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000, 30000, 30000
    ]);
    expect(onRetry).toHaveBeenCalledTimes(11);
  });

  test('retries an uncoded PostgreSQL connection loss', async () => {
    const attempt = mock(async () => 'connected');
    attempt.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
    const retry = mock(() => {});
    expect(await retryDatabaseStartup(attempt, retry, async () => {})).toBe('connected');
    expect(retry).toHaveBeenCalledWith('ECONNRESET', 1000);
  });

  test('startup fails immediately on invalid credentials or lease contention', async () => {
    const invalid = harness().client;
    invalid.connect.mockImplementationOnce(async () => {
      throw Object.assign(new Error('invalid credentials'), { code: '28P01' });
    });
    const occupied = harness(false).client;
    for (const client of [invalid, occupied]) {
      const wait = mock(async () => {});
      await expect(
        retryDatabaseStartup(
          () =>
            RuntimeLeaderLease.acquire(
              client as never,
              'application-one',
              mock(() => {})
            ),
          mock(() => {}),
          wait
        )
      ).rejects.toThrow(/invalid credentials|Runtime leader lease unavailable/);
      expect(wait).not.toHaveBeenCalled();
      expect(client.end).toHaveBeenCalledTimes(1);
    }
  });

  test('closes the session before attempting ownership if PostgreSQL rejects the idle timeout', async () => {
    const { client, acquire, onLost } = harness();
    client.query.mockImplementationOnce(async () => {
      throw new Error('idle timeout unavailable');
    });
    await expect(acquire()).rejects.toThrow('idle timeout unavailable');
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls[0]?.[0]).toMatchObject({
      text: "SET idle_session_timeout = '30s'"
    });
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(onLost).not.toHaveBeenCalled();
  });

  test('an expired heartbeat cannot be revived by a late successful ownership check', async () => {
    const { client, acquire, onLost } = harness();
    const lease = await acquire();
    client.query.mockImplementationOnce(async () => {
      (lease as unknown as { lastConfirmed: number }).lastConfirmed = performance.now() - 10_001;
      return { rows: [{ acquired: true, held: true }] };
    });
    expect(await lease.verify()).toBe(false);
    expect(lease.isHeld()).toBe(false);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost.mock.calls[0]![0].reason).toBe('heartbeat_expired');
    expect(onLost.mock.calls[0]![0].confirmation_age_ms).toBeGreaterThanOrEqual(10_000);
  });

  test('keys are stable per application and isolate distinct applications', async () => {
    const first = harness();
    const second = harness();
    const third = harness();
    await first.acquire();
    await second.acquire();
    await third.acquire('application-two');
    const key = (h: ReturnType<typeof harness>) =>
      (h.client.query.mock.calls[1]?.[0] as { values: string[] }).values[0];
    expect(key(first)).toBe(key(second));
    expect(key(first)).not.toBe(key(third));
  });

  test.each(['error', 'end'])('session %s revokes ownership and reports loss once', async event => {
    const { client, acquire, onLost } = harness();
    const lease = await acquire();
    client.emit(event, new Error('lost session'));
    client.emit(event, new Error('lost session'));
    expect(lease.isHeld()).toBe(false);
    expect(await lease.verify()).toBe(false);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost).toHaveBeenCalledWith({
      reason: 'session_' + event,
      confirmation_age_ms: expect.any(Number)
    });
    await lease.release();
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['query_timeout', new Error('Query read timeout')],
    ['verification_failed', new Error('private connection details')],
    ['verification_failed', undefined],
    ['lock_missing', false]
  ] as const)('revokes ownership once on %s without reconnecting', async (reason, result) => {
    const { client, acquire, onLost } = harness();
    const lease = await acquire();
    client.query.mockImplementationOnce(async () => {
      if (result instanceof Error) throw result;
      return { rows: result === undefined ? [] : [{ acquired: false, held: result }] };
    });
    expect(await lease.verify()).toBe(false);
    client.emit('end');
    expect(lease.isHeld()).toBe(false);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost).toHaveBeenCalledWith({ reason, confirmation_age_ms: expect.any(Number) });
    expect(client.connect).toHaveBeenCalledTimes(1);
  });

  test('concurrent admissions await the same ownership check', async () => {
    const { client, acquire } = harness();
    const lease = await acquire();
    let complete!: (value: { rows: { acquired: boolean; held: boolean }[] }) => void;
    client.query.mockImplementationOnce(() => new Promise(resolve => (complete = resolve)));
    const first = lease.verify();
    const second = lease.verify();
    expect(client.query).toHaveBeenCalledTimes(3);
    complete({ rows: [{ acquired: false, held: false }] });
    expect(await first).toBe(false);
    expect(await second).toBe(false);
  });

  test('release is idempotent and a late successful query cannot restore ownership', async () => {
    const { client, acquire, onLost } = harness();
    const lease = await acquire();
    let complete!: (value: { rows: { acquired: boolean; held: boolean }[] }) => void;
    client.query.mockImplementationOnce(() => new Promise(resolve => (complete = resolve)));
    const pending = lease.verify();
    await lease.release();
    await lease.release();
    complete({ rows: [{ acquired: true, held: true }] });
    expect(await pending).toBe(false);
    expect(lease.isHeld()).toBe(false);
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(onLost).not.toHaveBeenCalled();
  });
});
