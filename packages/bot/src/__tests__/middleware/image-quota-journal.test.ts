import { expect, mock, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdminAdapter } from '../../database/admin-adapter';
import {
  openLocalQuotaJournal,
  ScopedQuotaJournalReplay
} from '../../database/local-quota-journal';
import { ProviderQuotaJournal } from '../../middleware/provider-quota-journal';

test('replays measured and rejected outcomes after both stores recover', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-quota-fallback-'));
  let databaseAvailable = false;
  const record = mock(async () => {
    if (!databaseAvailable) throw new Error('database unavailable');
  });
  const commit = mock(async (key: string, amount: number) => ({
    idempotencyKey: key,
    status: 'committed' as const,
    reservedAmount: 3,
    actualAmount: amount,
    usageDate: '2026-01-01',
    idempotent: false
  }));
  const release = mock(async (key: string) => {
    if (!databaseAvailable) throw new Error('database unavailable');
    return {
      idempotencyKey: key,
      status: 'released' as const,
      reservedAmount: 1,
      actualAmount: null,
      usageDate: '2026-01-01',
      idempotent: false
    };
  });
  const journal = new ProviderQuotaJournal(
    {
      recoverUnstartedProviderQuota: mock(async () => true),
      settleAuthorizedProviderQuota: mock(async () => 'settled' as const),
      releaseRejectedImageQuotaUsage: release,
      recordQuotaUsageActual: record,
      commitQuotaUsage: commit
    },
    'app',
    async () => 'fixture',
    directory
  );
  try {
    await journal.prepare();
    for (const key of ['measured', 'rejected']) {
      journal.beginStart(key);
      journal.authorizeStart(key);
    }
    chmodSync(directory, 0o755);
    expect(() => journal.recordActual('measured', 2)).toThrow();
    expect(() =>
      journal.recordRejected('rejected', 'guild', 'user', {
        provider: 'openai',
        status: 404,
        code: 'model_not_found',
        requestId: 'req_fixture'
      })
    ).toThrow();
    journal.finish('measured');
    journal.finish('rejected');
    await journal.flush();
    expect(commit).not.toHaveBeenCalled();
    chmodSync(directory, 0o700);
    databaseAvailable = true;
    await journal.flush();
    await journal.flush();
    expect(commit.mock.calls).toEqual([['measured', 2]]);
    expect(release).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenLastCalledWith('rejected', 'guild', 'user', {
      status: 404,
      code: 'model_not_found',
      requestId: 'req_fixture'
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(['SQLITE_BUSY', 'SQLITE_FULL'])(
  'the final lease-loss sweep retries %s within its remaining time',
  async code => {
    const directory = mkdtempSync(join(tmpdir(), 'silo-quota-lease-busy-'));
    const journal = new ProviderQuotaJournal(
      {
        recoverUnstartedProviderQuota: mock(async () => true),
        settleAuthorizedProviderQuota: mock(async () => 'settled' as const),
        releaseRejectedImageQuotaUsage: mock(),
        recordQuotaUsageActual: mock(),
        commitQuotaUsage: mock()
      },
      'app',
      async () => 'fixture',
      directory
    );
    try {
      await journal.prepare();
      journal.beginStart('busy-write');
      journal.authorizeStart('busy-write');
      chmodSync(directory, 0o755);
      expect(() => journal.recordActual('busy-write', 2)).toThrow();
      expect(journal.finishOnLeaseLoss()).toEqual([
        { kind: 'actual', key: 'busy-write', actual_amount: 2 }
      ]);
      chmodSync(directory, 0o700);
      const persist = spyOn(
        journal as unknown as { persist: (...args: unknown[]) => void },
        'persist'
      ).mockImplementationOnce(() => {
        throw Object.assign(new Error('transient SQLite fixture error'), { code });
      });
      try {
        journal.retryDeferredPersistenceOnLeaseLoss(performance.now() + 250);
        expect(persist).toHaveBeenCalledTimes(2);
        expect(journal.finishOnLeaseLoss()).toEqual([]);
      } finally {
        persist.mockRestore();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
);

test('an authorization replay cannot archive a concurrent exact measurement', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-quota-handoff-'));
  const reading = Promise.withResolvers<void>();
  const result = Promise.withResolvers<'unverified_provider'>();
  const store = {
    recoverUnstartedProviderQuota: mock(async () => true),
    settleAuthorizedProviderQuota: mock(() => {
      reading.resolve();
      return result.promise;
    }),
    releaseRejectedImageQuotaUsage: mock(),
    recordQuotaUsageActual: mock(),
    commitQuotaUsage: mock()
  };
  const journal = () => new ProviderQuotaJournal(store, 'app', async () => 'fixture', directory);
  const previous = journal();
  try {
    await previous.prepare();
    previous.beginStart('fixture-key');
    previous.authorizeStart('fixture-key');
    previous.finish('fixture-key');
    const replay = journal().flush(Date.now() + 3 * 60 * 60 * 1000);
    await reading.promise;
    try {
      previous.recordActual('fixture-key', 300);
    } finally {
      result.resolve('unverified_provider');
      await replay;
    }
    const file = readdirSync(directory).find(name => name.endsWith('.sqlite'))!;
    const db = openLocalQuotaJournal(join(directory, file));
    try {
      expect(db.query('SELECT key, actual_amount FROM measurements').all()).toEqual([
        { key: 'fixture-key', actual_amount: 300 }
      ]);
      expect(db.query('SELECT key FROM unresolved_authorized_starts').all()).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a restarted worker claims recovery before the previous worker can authorize dispatch', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-image-start-claim-'));
  const identity = async () => 'fixture-database';
  const recovering = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<boolean>();
  const recover = mock<AdminAdapter['recoverUnstartedProviderQuota']>(() => {
    recovering.resolve();
    return settled.promise;
  });
  const store = {
    recoverUnstartedProviderQuota: recover,
    settleAuthorizedProviderQuota: mock(async () => 'settled' as const),
    releaseRejectedImageQuotaUsage: mock<AdminAdapter['releaseRejectedImageQuotaUsage']>(),
    recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(),
    commitQuotaUsage: mock<AdminAdapter['commitQuotaUsage']>()
  };
  const original = new ProviderQuotaJournal(store, 'app', identity, directory);
  const restarted = new ProviderQuotaJournal(store, 'app', identity, directory);
  try {
    await original.prepare();
    original.beginStart('start');
    const replay = restarted.flush();
    await recovering.promise;
    expect(() => original.authorizeStart('start')).toThrow('Provider quota start is missing');
    settled.resolve(true);
    await replay;
    await restarted.flush();
    expect(recover.mock.calls).toEqual([['start']]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('replay releases confirmed unstarted work and retains the unresolved dispatch receipt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-provider-dispatch-'));
  const identity = async () => 'fixture-database';
  const recover = mock(async (_key: string) => true);
  const store = {
    recoverUnstartedProviderQuota: recover,
    settleAuthorizedProviderQuota: mock(async () => 'settled' as const),
    releaseRejectedImageQuotaUsage: mock<AdminAdapter['releaseRejectedImageQuotaUsage']>(),
    recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(),
    commitQuotaUsage: mock<AdminAdapter['commitQuotaUsage']>()
  };
  try {
    const first = new ProviderQuotaJournal(store, 'app', identity, directory);
    await first.prepare();
    first.beginStart('unstarted');
    first.beginStart('dispatch-uncertain');
    first.authorizeStart('dispatch-uncertain');
    const restarted = new ProviderQuotaJournal(store, 'app', identity, directory);
    await restarted.flush();
    expect(recover.mock.calls).toEqual([['unstarted']]);

    const namespace = createHash('sha256')
      .update(JSON.stringify(['app', 'fixture-database']))
      .digest('hex');
    const db = openLocalQuotaJournal(join(directory, `image-rejections-${namespace}.sqlite`));
    try {
      const receipts = () => db.query('SELECT key FROM authorized_starts').all();
      expect(receipts()).toEqual([{ key: 'dispatch-uncertain' }]);
      restarted.recordActual('dispatch-uncertain', 2);
      expect(receipts()).toEqual([]);
      expect(db.query('SELECT key, actual_amount FROM measurements').all()).toEqual([
        { key: 'dispatch-uncertain', actual_amount: 2 }
      ]);
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('replays a prior-format rejection after a database outage and restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-image-rejection-'));
  const identity = async () => 'fixture-database';
  const evidence = {
    provider: 'openai',
    status: 404,
    code: 'model_not_found',
    requestId: 'req_test'
  } as const;
  const release = mock<AdminAdapter['releaseRejectedImageQuotaUsage']>(async key => ({
    idempotencyKey: key,
    status: 'released' as const,
    reservedAmount: 1,
    actualAmount: null,
    usageDate: '2026-01-01',
    idempotent: false
  }));
  const store = {
    recoverUnstartedProviderQuota: mock<AdminAdapter['recoverUnstartedProviderQuota']>(),
    settleAuthorizedProviderQuota: mock(async () => 'settled' as const),
    releaseRejectedImageQuotaUsage: release,
    recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(),
    commitQuotaUsage: mock<AdminAdapter['commitQuotaUsage']>()
  };
  try {
    const namespace = createHash('sha256')
      .update(JSON.stringify(['app', 'fixture-database']))
      .digest('hex');
    const legacy = openLocalQuotaJournal(join(directory, `image-rejections-${namespace}.sqlite`));
    try {
      legacy.exec(`CREATE TABLE rejections (
        key TEXT PRIMARY KEY, guild TEXT NOT NULL, user TEXT NOT NULL,
        status INTEGER NOT NULL, request_id TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0
      )`);
      legacy.run(
        'INSERT INTO rejections (key, guild, user, status, request_id) VALUES (?, ?, ?, ?, ?)',
        ['rejection', 'guild', 'member', evidence.status, evidence.requestId]
      );
    } finally {
      legacy.close();
    }
    const original = new ProviderQuotaJournal(
      {
        ...store,
        releaseRejectedImageQuotaUsage: async () => {
          throw new Error('database unavailable');
        }
      },
      'app',
      identity,
      directory
    );
    await original.prepare();
    original.recordRejected('settled', 'guild', 'member', evidence);
    original.acknowledge('settled', 'rejected');
    await original.flush();
    const restarted = new ProviderQuotaJournal(store, 'app', identity, directory);
    await restarted.flush(Date.now() + 61_000);
    await restarted.flush(Date.now() + 61_000);
    expect(release.mock.calls).toEqual([
      [
        'rejection',
        'guild',
        'member',
        { status: 404, code: 'model_not_found', requestId: 'req_test' }
      ]
    ]);
    expect(store.recordQuotaUsageActual).not.toHaveBeenCalled();
    expect(store.commitQuotaUsage).not.toHaveBeenCalled();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('shutdown retries confirmed provider outcomes without waiting for their retry interval', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-provider-drain-'));
  const release = mock<AdminAdapter['releaseRejectedImageQuotaUsage']>(async key => ({
    idempotencyKey: key,
    status: 'released',
    reservedAmount: 1,
    actualAmount: null,
    usageDate: '2026-01-01',
    idempotent: false
  }));
  release.mockRejectedValueOnce(new Error('database temporarily unavailable'));
  const store = {
    recoverUnstartedProviderQuota: mock<AdminAdapter['recoverUnstartedProviderQuota']>(),
    settleAuthorizedProviderQuota: mock<AdminAdapter['settleAuthorizedProviderQuota']>(),
    releaseRejectedImageQuotaUsage: release,
    recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(),
    commitQuotaUsage: mock<AdminAdapter['commitQuotaUsage']>()
  };
  const journal = new ProviderQuotaJournal(store, 'app', async () => 'database', directory);
  try {
    await journal.prepare();
    journal.recordRejected('rejected', 'guild', 'user', {
      provider: 'openai',
      status: 404,
      code: 'model_not_found',
      requestId: 'req_fixture'
    });
    await journal.flush();
    await journal.drainOnShutdown(new AbortController().signal);
    expect(release).toHaveBeenCalledTimes(2);
    expect(store.settleAuthorizedProviderQuota).not.toHaveBeenCalled();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('scoped provider replay progresses past foreign entries without consuming them', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-provider-scoped-'));
  const commit = mock<AdminAdapter['commitQuotaUsage']>(async (key, amount) => ({
    idempotencyKey: key,
    status: 'committed',
    reservedAmount: 1,
    actualAmount: amount,
    usageDate: '2026-01-01',
    idempotent: false
  }));
  const store = {
    recoverUnstartedProviderQuota: mock<AdminAdapter['recoverUnstartedProviderQuota']>(),
    settleAuthorizedProviderQuota: mock<AdminAdapter['settleAuthorizedProviderQuota']>(),
    releaseRejectedImageQuotaUsage: mock<AdminAdapter['releaseRejectedImageQuotaUsage']>(),
    recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(async () => {}),
    commitQuotaUsage: commit
  };
  const identity = async () => 'database';
  const shared = new ProviderQuotaJournal(store, 'app', identity, directory);
  const scope = new ScopedQuotaJournalReplay(
    async keys => new Set(keys.filter(key => key.startsWith('z-local')))
  );
  const scoped = new ProviderQuotaJournal(store, 'app', identity, directory, scope);
  try {
    await shared.prepare();
    for (let index = 0; index < 101; index++) shared.recordActual('foreign-' + index, 1);
    shared.recordActual('z-local', 1);
    await scoped.flush();
    expect(commit).not.toHaveBeenCalled();
    await scoped.flush();
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith('z-local', 1);
    shared.recordActual('z-local-shutdown', 2);
    await scoped.drainOnShutdown(new AbortController().signal);
    expect(commit.mock.calls).toEqual([
      ['z-local', 1],
      ['z-local-shutdown', 2]
    ]);
    await shared.flush();
    expect(commit).toHaveBeenCalledWith('foreign-0', 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an authorized replay continues after a retry deadline write hits a writer lock', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-provider-authorized-lock-'));
  const store = {
    recoverUnstartedProviderQuota: mock<AdminAdapter['recoverUnstartedProviderQuota']>(),
    settleAuthorizedProviderQuota: mock<AdminAdapter['settleAuthorizedProviderQuota']>(),
    releaseRejectedImageQuotaUsage: mock<AdminAdapter['releaseRejectedImageQuotaUsage']>(),
    recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(),
    commitQuotaUsage: mock<AdminAdapter['commitQuotaUsage']>()
  };
  const journal = new ProviderQuotaJournal(store, 'app', async () => 'database', directory);
  try {
    await journal.prepare();
    for (const key of ['locked', 'independent']) {
      journal.beginStart(key);
      journal.authorizeStart(key);
      journal.finish(key);
    }
    const path = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
    const blocker = openLocalQuotaJournal(join(directory, path));
    try {
      blocker.run("UPDATE authorized_starts SET authorized_at = 1 WHERE key = 'locked'");
      store.settleAuthorizedProviderQuota.mockImplementation(async key => {
        if (key === 'locked') {
          blocker.exec('BEGIN IMMEDIATE');
          return 'pending';
        }
        blocker.exec('ROLLBACK');
        return 'settled';
      });
      await journal.flush(Date.now() + 3 * 60 * 60_000);
      expect(store.settleAuthorizedProviderQuota.mock.calls).toEqual([['locked'], ['independent']]);
      expect(blocker.query('SELECT key FROM authorized_starts').all()).toEqual([{ key: 'locked' }]);
    } finally {
      blocker.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('shutdown replay continues when retrying one outcome hits a SQLite writer lock', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-provider-drain-lock-'));
  const store = {
    recoverUnstartedProviderQuota: mock<AdminAdapter['recoverUnstartedProviderQuota']>(),
    settleAuthorizedProviderQuota: mock<AdminAdapter['settleAuthorizedProviderQuota']>(),
    releaseRejectedImageQuotaUsage: mock<AdminAdapter['releaseRejectedImageQuotaUsage']>(),
    recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(async () => {}),
    commitQuotaUsage: mock<AdminAdapter['commitQuotaUsage']>()
  };
  const journal = new ProviderQuotaJournal(store, 'app', async () => 'database', directory);
  try {
    await journal.prepare();
    journal.recordActual('locked', 1);
    journal.recordActual('independent', 1);
    const path = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
    const blocker = openLocalQuotaJournal(join(directory, path));
    try {
      store.commitQuotaUsage.mockImplementation(async (key, amount) => {
        if (key === 'locked') {
          blocker.exec('BEGIN IMMEDIATE');
          throw new Error('temporary PostgreSQL failure');
        }
        blocker.exec('ROLLBACK');
        return {
          idempotencyKey: key,
          status: 'committed',
          reservedAmount: 1,
          actualAmount: amount,
          usageDate: '2026-01-01',
          idempotent: false
        };
      });
      await journal.drainOnShutdown(new AbortController().signal);
      expect(store.commitQuotaUsage.mock.calls.map(([key]) => key)).toEqual([
        'locked',
        'independent'
      ]);
      expect(blocker.query('SELECT key FROM measurements').all()).toEqual([{ key: 'locked' }]);
    } finally {
      blocker.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('shutdown persists memory-only outcomes beyond the periodic replay batch', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-provider-drain-backlog-'));
  const identity = async () => 'database';
  const commit = mock<AdminAdapter['commitQuotaUsage']>(async (key, amount) => ({
    idempotencyKey: key,
    status: 'committed',
    reservedAmount: 1,
    actualAmount: amount,
    usageDate: '2026-01-01',
    idempotent: false
  }));
  const store = {
    recoverUnstartedProviderQuota: mock<AdminAdapter['recoverUnstartedProviderQuota']>(),
    settleAuthorizedProviderQuota: mock<AdminAdapter['settleAuthorizedProviderQuota']>(),
    releaseRejectedImageQuotaUsage: mock<AdminAdapter['releaseRejectedImageQuotaUsage']>(),
    recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(async () => {}),
    commitQuotaUsage: commit
  };
  const journal = new ProviderQuotaJournal(store, 'app', identity, directory);
  try {
    await journal.prepare();
    chmodSync(directory, 0o755);
    for (let index = 0; index < 26; index++) {
      expect(() => journal.recordActual(`outcome-${index}`, 1)).toThrow();
    }
    chmodSync(directory, 0o700);
    await journal.drainOnShutdown(new AbortController().signal);
    const restarted = new ProviderQuotaJournal(store, 'app', identity, directory);
    await restarted.flush();
    expect(commit).toHaveBeenCalledTimes(26);
    expect(commit).toHaveBeenCalledWith('outcome-25', 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(['periodic', 'shutdown'])(
  'shutdown saves an outcome while %s PostgreSQL settlement is blocked',
  async owner => {
    const directory = mkdtempSync(join(tmpdir(), 'silo-provider-drain-busy-'));
    const identity = async () => 'database';
    const started = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<never>();
    const release = mock<AdminAdapter['releaseRejectedImageQuotaUsage']>()
      .mockImplementationOnce(() => {
        started.resolve();
        return blocked.promise;
      })
      .mockImplementation(async key => ({
        idempotencyKey: key,
        status: 'released',
        reservedAmount: 1,
        actualAmount: null,
        usageDate: '2026-01-01',
        idempotent: false
      }));
    const store = {
      recoverUnstartedProviderQuota: mock<AdminAdapter['recoverUnstartedProviderQuota']>(),
      settleAuthorizedProviderQuota: mock<AdminAdapter['settleAuthorizedProviderQuota']>(),
      releaseRejectedImageQuotaUsage: release,
      recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(),
      commitQuotaUsage: mock<AdminAdapter['commitQuotaUsage']>()
    };
    const journal = new ProviderQuotaJournal(store, 'app', identity, directory);
    try {
      await journal.prepare();
      chmodSync(directory, 0o755);
      expect(() =>
        journal.recordRejected('pending', 'guild', 'user', {
          provider: 'openai',
          status: 404,
          code: 'model_not_found',
          requestId: 'req_fixture'
        })
      ).toThrow();
      const controller = new AbortController();
      const periodic = owner === 'periodic' ? journal.flush() : undefined;
      if (periodic) await started.promise;
      const shutdown = journal.drainOnShutdown(controller.signal);
      await started.promise;
      chmodSync(directory, 0o700);
      controller.abort();
      expect(release).toHaveBeenCalledTimes(1);
      blocked.reject(new Error('database unavailable'));
      await Promise.all([periodic, shutdown]);

      await new ProviderQuotaJournal(store, 'app', identity, directory).flush();
      expect(release).toHaveBeenCalledTimes(2);
      expect(release).toHaveBeenLastCalledWith('pending', 'guild', 'user', {
        status: 404,
        code: 'model_not_found',
        requestId: 'req_fixture'
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
);

test('persists a fifth deferred outcome while all shutdown settlement workers are busy', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-provider-drain-queued-'));
  const identity = async () => 'database';
  const blocked = Promise.withResolvers<never>();
  const firstBatch = Promise.withResolvers<void>();
  let healthy = false;
  const release = mock<AdminAdapter['releaseRejectedImageQuotaUsage']>(async key => {
    if (!healthy) {
      if (release.mock.calls.length === 4) firstBatch.resolve();
      return blocked.promise;
    }
    return {
      idempotencyKey: key,
      status: 'released',
      reservedAmount: 1,
      actualAmount: null,
      usageDate: '2026-01-01',
      idempotent: false
    };
  });
  const store = {
    recoverUnstartedProviderQuota: mock<AdminAdapter['recoverUnstartedProviderQuota']>(),
    settleAuthorizedProviderQuota: mock<AdminAdapter['settleAuthorizedProviderQuota']>(),
    releaseRejectedImageQuotaUsage: release,
    recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(),
    commitQuotaUsage: mock<AdminAdapter['commitQuotaUsage']>()
  };
  const journal = new ProviderQuotaJournal(store, 'app', identity, directory);
  try {
    await journal.prepare();
    chmodSync(directory, 0o755);
    for (let index = 1; index <= 5; index++) {
      expect(() =>
        journal.recordRejected('pending-' + index, 'guild', 'user', {
          provider: 'openai',
          status: 404,
          code: 'model_not_found',
          requestId: 'req_fixture'
        })
      ).toThrow();
    }
    const controller = new AbortController();
    const shutdown = journal.drainOnShutdown(controller.signal);
    await firstBatch.promise;
    expect(release).toHaveBeenCalledTimes(4);
    chmodSync(directory, 0o700);
    controller.abort();
    blocked.reject(new Error('database unavailable'));
    await shutdown;
    healthy = true;
    await new ProviderQuotaJournal(store, 'app', identity, directory).flush();
    expect(release.mock.calls.some(([key]) => key === 'pending-5')).toBe(true);
    expect(release).toHaveBeenCalledTimes(9);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('shutdown retains a late rejection until its dispatched operation finishes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'silo-provider-drain-late-'));
  const release = mock<AdminAdapter['releaseRejectedImageQuotaUsage']>(async key => ({
    idempotencyKey: key,
    status: 'released',
    reservedAmount: 1,
    actualAmount: null,
    usageDate: '2026-01-01',
    idempotent: false
  }));
  const store = {
    recoverUnstartedProviderQuota: mock<AdminAdapter['recoverUnstartedProviderQuota']>(),
    settleAuthorizedProviderQuota: mock<AdminAdapter['settleAuthorizedProviderQuota']>(),
    releaseRejectedImageQuotaUsage: release,
    recordQuotaUsageActual: mock<AdminAdapter['recordQuotaUsageActual']>(),
    commitQuotaUsage: mock<AdminAdapter['commitQuotaUsage']>()
  };
  const journal = new ProviderQuotaJournal(store, 'app', async () => 'database', directory);
  const controller = new AbortController();
  const late = 'late-image';
  try {
    await journal.prepare();
    journal.beginStart(late);
    journal.authorizeStart(late);
    let drained = false;
    const drain = journal.drainOnShutdown(controller.signal).then(() => {
      drained = true;
    });
    await Bun.sleep(0);
    expect(drained).toBe(false);
    expect(() => journal.beginStart('new-image')).toThrow('closing');
    chmodSync(directory, 0o755);
    expect(() =>
      journal.recordRejected(late, 'guild', 'user', {
        provider: 'openai',
        status: 404,
        code: 'model_not_found',
        requestId: 'req_late_fixture'
      })
    ).toThrow();
    chmodSync(directory, 0o700);
    journal.finish(late);

    await drain;
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(late, 'guild', 'user', {
      status: 404,
      code: 'model_not_found',
      requestId: 'req_late_fixture'
    });
  } finally {
    controller.abort();
    rmSync(directory, { recursive: true, force: true });
  }
});
