import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { logger } from '@silo/core';
import { VoiceQuotaJournal } from '../../voice/quota-journal';
import {
  openLocalQuotaJournal,
  ScopedQuotaJournalReplay
} from '../../database/local-quota-journal';

let directory: string;
const database = 'silo-fixture-database';
const recoverVoiceQuotaStart = async () => false;
const getVoiceQuotaReservation = async () => ({ status: 'attempted' as const, actualAmount: null });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'silo-voice-quota-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

test.each(['reserved', 'released'] as const)(
  'preserves a measurement as unsettled when the restored reservation is %s',
  async status => {
    const commitQuotaUsage = mock(async () => {
      throw new Error('cannot commit');
    });
    const store = {
      commitQuotaUsage,
      recoverVoiceQuotaStart,
      getVoiceQuotaReservation: async () => ({ status, actualAmount: null })
    };
    const original = new VoiceQuotaJournal(store, 'app', database, directory);
    original.record('restored-voice', 2);
    const restarted = new VoiceQuotaJournal(store, 'app', database, directory);
    await restarted.flush();
    await restarted.flush(Date.now() + 61_000);
    expect(commitQuotaUsage).toHaveBeenCalledTimes(1);
    const journalPath = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
    const db = openLocalQuotaJournal(join(directory, journalPath));
    try {
      expect(db.query('SELECT * FROM unsettled').all()).toEqual([
        { reservation_key: 'restored-voice', minutes: 2, reservation_status: status }
      ]);
      expect(db.query('SELECT * FROM pending').all()).toEqual([]);
    } finally {
      db.close();
    }
  }
);

test('replays an unreadable measurement after the backend regains access', async () => {
  let visible = false;
  const commit = mock(async (key: string, amount: number) => {
    if (!visible) throw new Error('cannot commit');
    return {
      idempotencyKey: key,
      status: 'committed' as const,
      reservedAmount: 10,
      actualAmount: amount,
      usageDate: '2026-01-01',
      idempotent: false
    };
  });
  const journal = new VoiceQuotaJournal(
    {
      commitQuotaUsage: commit,
      recoverVoiceQuotaStart,
      getVoiceQuotaReservation: async () => (visible ? getVoiceQuotaReservation() : null)
    },
    'app',
    database,
    directory
  );
  journal.record('scoped-voice', 2);
  await journal.flush();
  const journalPath = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
  const db = openLocalQuotaJournal(join(directory, journalPath));
  try {
    expect(db.query('SELECT minutes FROM pending').all()).toEqual([{ minutes: 2 }]);
    expect(db.query('SELECT * FROM unsettled').all()).toEqual([]);
    visible = true;
    await journal.flush(Date.now() + 61_000);
    expect(db.query('SELECT * FROM pending').all()).toEqual([]);
    expect(commit.mock.calls.map(call => call.slice(0, 2))).toEqual([
      ['scoped-voice', 2],
      ['scoped-voice', 2]
    ]);
  } finally {
    db.close();
  }
});

test('retries ambiguous acknowledgements for the same amount, then removes the journaled entry', async () => {
  const commit = mock(async (key: string, amount: number, _timeout?: number) => ({
    idempotencyKey: key,
    status: 'committed' as const,
    reservedAmount: 10,
    actualAmount: amount,
    usageDate: '2026-01-01',
    idempotent: true
  }));
  const original = new VoiceQuotaJournal(
    {
      recoverVoiceQuotaStart,
      getVoiceQuotaReservation,
      commitQuotaUsage: async (key, amount, timeout) => {
        await commit(key, amount, timeout);
        throw new Error('acknowledgement lost');
      }
    },
    'app',
    database,
    directory
  );
  original.record('voice-reservation', 2);
  original.record('voice-reservation', 2);
  expect(() => original.record('voice-reservation', 3)).toThrow('Conflicting');
  await original.flush();

  const otherTarget = new VoiceQuotaJournal(
    { commitQuotaUsage: commit, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    'other-database',
    directory
  );
  await otherTarget.flush(Date.now() + 61_000);
  expect(commit).toHaveBeenCalledTimes(1);

  const restarted = new VoiceQuotaJournal(
    { commitQuotaUsage: commit, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  await restarted.flush(Date.now() + 61_000);
  await restarted.flush(Date.now() + 61_000);

  expect(commit.mock.calls).toEqual([
    ['voice-reservation', 2, 5_000],
    ['voice-reservation', 2, 5_000]
  ]);
});

test('a measurement arriving during voice replay is picked up by a follow-up pass', async () => {
  const entered = Promise.withResolvers<void>();
  const finishReplay = Promise.withResolvers<void>();
  const commit = mock(async (key: string, minutes: number) => {
    if (key === 'first') {
      entered.resolve();
      await finishReplay.promise;
    }
    return {
      idempotencyKey: key,
      status: 'committed' as const,
      reservedAmount: 10,
      actualAmount: minutes,
      usageDate: '2026-01-01',
      idempotent: false
    };
  });
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage: commit, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  journal.record('first', 1);
  const replay = journal.flush();
  await entered.promise;
  journal.record('second', 2);
  const followUp = journal.flush();
  finishReplay.resolve();
  await Promise.all([replay, followUp]);
  expect(commit.mock.calls.map(([key, minutes]) => [key, minutes])).toEqual([
    ['first', 1],
    ['second', 2]
  ]);
});

test('shutdown settles a new memory-only measurement before unrelated replay finishes', async () => {
  const entered = Promise.withResolvers<void>();
  const finishReplay = Promise.withResolvers<void>();
  const commit = mock(async (key: string, minutes: number) => {
    if (key === 'first') {
      entered.resolve();
      await finishReplay.promise;
    }
    return {
      idempotencyKey: key,
      status: 'committed' as const,
      reservedAmount: 10,
      actualAmount: minutes,
      usageDate: '2026-01-01',
      idempotent: false
    };
  });
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage: commit, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  journal.record('first', 1);
  journal.begin('late');
  journal.authorize('late', 10);
  const replay = journal.flush();
  await entered.promise;
  chmodSync(directory, 0o755);
  journal.record('late', 2);
  const drain = journal.drainOnShutdown(new AbortController().signal);
  await drain;
  expect(commit).toHaveBeenCalledTimes(2);
  finishReplay.resolve();
  await replay;
  expect(commit.mock.calls.map(([key, minutes]) => [key, minutes])).toEqual([
    ['first', 1],
    ['late', 2]
  ]);
  chmodSync(directory, 0o700);
});

test('removes a fallback start when SQLite recovers after direct exact settlement', async () => {
  const commitQuotaUsage = mock(async (key: string, minutes: number) => {
    chmodSync(directory, 0o700);
    return {
      idempotencyKey: key,
      status: 'committed' as const,
      reservedAmount: 10,
      actualAmount: minutes,
      usageDate: '2026-01-01',
      idempotent: false
    };
  });
  const recover = mock(recoverVoiceQuotaStart);
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage, recoverVoiceQuotaStart: recover, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  journal.begin('direct');
  journal.authorize('direct', 10);
  chmodSync(directory, 0o755);
  try {
    journal.record('direct', 2);
    await journal.flush(Date.now() + 11 * 60_000);
    expect(commitQuotaUsage).toHaveBeenCalledTimes(1);
    expect(recover).not.toHaveBeenCalled();
    const path = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
    const db = openLocalQuotaJournal(join(directory, path));
    try {
      expect(db.query('SELECT * FROM voice_starts').all()).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    chmodSync(directory, 0o700);
  }
});

test('a locked voice settlement does not block another shutdown measurement', async () => {
  const unlock = Promise.withResolvers<void>();
  const secondFinished = Promise.withResolvers<void>();
  const commit = mock(async (key: string, amount: number) => {
    if (key === 'locked') await unlock.promise;
    else secondFinished.resolve();
    return {
      idempotencyKey: key,
      status: 'committed' as const,
      reservedAmount: 10,
      actualAmount: amount,
      usageDate: '2026-01-01',
      idempotent: false
    };
  });
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage: commit, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  for (const key of ['locked', 'independent']) {
    journal.begin(key);
    journal.authorize(key, 10);
  }
  chmodSync(directory, 0o755);
  journal.record('locked', 2);
  journal.record('independent', 3);
  const drain = journal.drainOnShutdown(AbortSignal.timeout(1000));
  await secondFinished.promise;
  expect(commit.mock.calls.map(([key, amount]) => [key, amount])).toEqual([
    ['locked', 2],
    ['independent', 3]
  ]);
  unlock.resolve();
  await drain;
  chmodSync(directory, 0o700);
});

test('later voice measurements run when the first shutdown batch stalls', async () => {
  const locked = Promise.withResolvers<void>();
  const commit = mock(async (key: string, minutes: number) => {
    if (key !== 'later') await locked.promise;
    return {
      idempotencyKey: key,
      status: 'committed' as const,
      reservedAmount: 10,
      actualAmount: minutes,
      usageDate: '2026-01-01',
      idempotent: false
    };
  });
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage: commit, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  const keys = [...Array.from({ length: 20 }, (_, index) => `locked-${index}`), 'later'];
  for (const key of keys) {
    journal.begin(key);
    journal.authorize(key, 10);
  }
  chmodSync(directory, 0o755);
  try {
    for (const key of keys) journal.record(key, 2);
    await journal.drainOnShutdown(AbortSignal.timeout(750), performance.now() + 750);
    expect(commit.mock.calls.map(call => call.slice(0, 2))).toEqual(keys.map(key => [key, 2]));
  } finally {
    locked.resolve();
    chmodSync(directory, 0o700);
  }
});

test('a slow initial journal sweep still leaves time for every PostgreSQL attempt', async () => {
  const operations: string[] = [];
  const commitQuotaUsage = mock(async (key: string, minutes: number) => {
    operations.push('postgres');
    return {
      idempotencyKey: key,
      status: 'committed' as const,
      reservedAmount: 10,
      actualAmount: minutes,
      usageDate: '2026-01-01',
      idempotent: false
    };
  });
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  const keys = ['slow-volume-a', 'slow-volume-b', 'slow-volume-c'];
  for (const key of keys) {
    journal.begin(key);
    journal.authorize(key, 10);
  }
  chmodSync(directory, 0o755);
  for (const key of keys) journal.record(key, 2);
  const record = journal.record.bind(journal);
  const write = spyOn(journal, 'record').mockImplementation((key, minutes, waitForWriter) => {
    operations.push('sqlite');
    Bun.sleepSync(70);
    return record(key, minutes, waitForWriter);
  });
  try {
    await journal.drainOnShutdown(AbortSignal.timeout(600), performance.now() + 600);
    expect(operations).toEqual(['sqlite', 'postgres', 'postgres', 'postgres']);
    expect(commitQuotaUsage.mock.calls.map(call => call.slice(0, 2))).toEqual(
      keys.map(key => [key, 2])
    );
  } finally {
    write.mockRestore();
    chmodSync(directory, 0o700);
  }
});

test('retries SQLite when a shutdown commit fails and journal storage recovers', async () => {
  const commitQuotaUsage = mock(async () => {
    chmodSync(directory, 0o700);
    throw new Error('temporary PostgreSQL failure');
  });
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  journal.begin('restart-measurement');
  journal.authorize('restart-measurement', 10);
  chmodSync(directory, 0o755);
  try {
    journal.record('restart-measurement', 2);
    await journal.drainOnShutdown(AbortSignal.timeout(1_000));
  } finally {
    chmodSync(directory, 0o700);
  }
  expect(commitQuotaUsage).toHaveBeenCalledTimes(1);
  const journalPath = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
  const db = openLocalQuotaJournal(join(directory, journalPath));
  try {
    expect(db.query('SELECT reservation_key, minutes FROM pending').all()).toEqual([
      { reservation_key: 'restart-measurement', minutes: 2 }
    ]);
    expect(db.query('SELECT * FROM voice_starts').all()).toEqual([]);
  } finally {
    db.close();
  }
});

test('a transient journal failure after PostgreSQL failure is retried during shutdown', async () => {
  const commitQuotaUsage = mock(async () => {
    throw new Error('temporary PostgreSQL failure');
  });
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  const key = 'shutdown-retry';
  journal.begin(key);
  journal.authorize(key, 10);
  const storageFailure = () => {
    throw Object.assign(new Error('temporary journal write failure'), { code: 'EIO' });
  };
  const write = spyOn(journal as unknown as { write: (...args: unknown[]) => void }, 'write')
    .mockImplementationOnce(storageFailure)
    .mockImplementationOnce(storageFailure)
    .mockImplementationOnce(storageFailure);
  try {
    journal.record(key, 2);
    await journal.drainOnShutdown(AbortSignal.timeout(500), performance.now() + 500);
    expect(commitQuotaUsage).toHaveBeenCalledTimes(1);
    expect(write.mock.calls).toEqual([
      [key, 2, true],
      [key, 2, false],
      [key, 2, false],
      [key, 2, false]
    ]);
    const path = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
    const db = openLocalQuotaJournal(join(directory, path));
    try {
      expect(db.query('SELECT reservation_key, minutes FROM pending').all()).toEqual([
        { reservation_key: key, minutes: 2 }
      ]);
    } finally {
      db.close();
    }
  } finally {
    write.mockRestore();
  }
});

test('an unreadable voice start remains queued and replays after access returns', async () => {
  let visible = false;
  const recover = mock(async (_key: string, _minutes: number) => visible);
  const journal = new VoiceQuotaJournal(
    {
      commitQuotaUsage: mock(),
      recoverVoiceQuotaStart: recover,
      getVoiceQuotaReservation: async () => (visible ? getVoiceQuotaReservation() : null)
    },
    'app',
    database,
    directory
  );
  journal.begin('unreadable-start');
  journal.authorize('unreadable-start', 10);
  journal.cancel('unreadable-start');
  const later = Date.now() + 12 * 60_000;
  await journal.flush(later);
  const db = openLocalQuotaJournal(
    join(
      directory,
      readdirSync(directory).find(file => file.endsWith('.sqlite'))!
    )
  );
  try {
    expect(db.query('SELECT reservation_key, fallback_minutes FROM voice_starts').all()).toEqual([
      { reservation_key: 'unreadable-start', fallback_minutes: 10 }
    ]);
    expect(db.query('SELECT * FROM unsettled_starts').all()).toEqual([]);
    visible = true;
    await journal.flush(later + 61_000);
    expect(recover.mock.calls).toEqual([
      ['unreadable-start', 10],
      ['unreadable-start', 10]
    ]);
    expect(db.query('SELECT * FROM voice_starts').all()).toEqual([]);
  } finally {
    db.close();
  }
});

test('recovery skips a start authorized after reading its fallback', async () => {
  const original = new VoiceQuotaJournal(
    { commitQuotaUsage: mock(), recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  original.begin('earlier-start');
  original.begin('later-start');
  const recover = mock(async (key: string, _minutes: number) => {
    if (key === 'earlier-start') original.authorize('later-start', 10);
    return true;
  });
  const successor = new VoiceQuotaJournal(
    { commitQuotaUsage: mock(), recoverVoiceQuotaStart: recover, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );

  await successor.flush();

  expect(recover.mock.calls).toEqual([['earlier-start', 0]]);
});

test('a successor fences late authorization when it claims a legacy start for recovery', async () => {
  const original = new VoiceQuotaJournal(
    { commitQuotaUsage: mock(), recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  original.begin('retired-start');
  const journalPath = readdirSync(directory).find(file => file.endsWith('.sqlite'))!;
  const db = openLocalQuotaJournal(join(directory, journalPath));
  try {
    db.exec('ALTER TABLE voice_starts DROP COLUMN recovering');
  } finally {
    db.close();
  }

  const claimed = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<boolean>();
  const recover = mock((_key: string, _minutes: number) => {
    claimed.resolve();
    return finish.promise;
  });
  const successor = new VoiceQuotaJournal(
    { commitQuotaUsage: mock(), recoverVoiceQuotaStart: recover, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  const replay = successor.flush();
  try {
    await Promise.race([
      claimed.promise,
      replay.then(() => {
        throw new Error('Start was not claimed');
      })
    ]);
    expect(() => original.authorize('retired-start', 10)).toThrow('missing or in recovery');
    expect(recover.mock.calls).toEqual([['retired-start', 0]]);
  } finally {
    finish.resolve(true);
    await replay;
  }
});

test('failed abandoned starts back off so later reservations are recovered', async () => {
  const blocked = Array.from({ length: 25 }, (_, index) => `blocked-${index}`);
  const recover = mock(async (key: string, _minutes: number) => {
    if (key === blocked[0]) throw new Error('temporary database failure');
    return key === 'recoverable';
  });
  const store = {
    commitQuotaUsage: mock(),
    recoverVoiceQuotaStart: recover,
    getVoiceQuotaReservation
  };
  const original = new VoiceQuotaJournal(store, 'app', database, directory);
  for (const key of [...blocked, 'recoverable']) original.begin(key);

  const restarted = new VoiceQuotaJournal(store, 'app', database, directory);
  const now = Date.now();
  await restarted.flush(now);
  expect(recover.mock.calls.map(([key]) => key)).toEqual(blocked);

  recover.mockClear();
  await restarted.flush(now);
  expect(recover.mock.calls).toEqual([['recoverable', 0]]);

  recover.mockClear();
  await restarted.flush(now + 65_000);
  expect(recover.mock.calls.map(([key]) => key)).toEqual(blocked);
});

test('late replay claims keep the full recovery cooldown', async () => {
  const recover = mock(async () => false);
  const store = {
    commitQuotaUsage: mock(),
    recoverVoiceQuotaStart: recover,
    getVoiceQuotaReservation
  };
  const original = new VoiceQuotaJournal(store, 'app', database, directory);
  original.begin('delayed-start');
  const restarted = new VoiceQuotaJournal(store, 'app', database, directory);
  const cutoff = Date.now();
  const clock = spyOn(Date, 'now').mockReturnValue(cutoff + 65_000);
  try {
    await restarted.flush(cutoff);
    await restarted.flush(cutoff + 65_000);
    expect(recover).toHaveBeenCalledTimes(1);
    await restarted.flush(cutoff + 125_000);
    expect(recover).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

test('lease-loss persistence retries a busy voice journal before its deadline', async () => {
  const journal = new VoiceQuotaJournal(
    {
      commitQuotaUsage: mock(),
      recoverVoiceQuotaStart,
      getVoiceQuotaReservation
    },
    'app',
    database,
    directory
  );
  journal.begin('voice-busy');
  journal.authorize('voice-busy', 10);
  chmodSync(directory, 0o755);
  journal.record('voice-busy', 2);
  chmodSync(directory, 0o700);
  const write = spyOn(
    journal as unknown as { write: (...args: unknown[]) => void },
    'write'
  ).mockImplementationOnce(() => {
    throw Object.assign(new Error('transient SQLite fixture error'), { code: 'SQLITE_BUSY' });
  });
  const warning = spyOn(logger, 'warn');
  try {
    journal.retryDeferredPersistenceOnLeaseLoss(performance.now() + 250);
    expect(write).toHaveBeenCalledTimes(2);
    expect(warning).not.toHaveBeenCalled();
    const filename = readdirSync(directory).find(name => name.endsWith('.sqlite'))!;
    const db = openLocalQuotaJournal(join(directory, filename));
    try {
      expect(db.query('SELECT reservation_key, minutes FROM pending').all()).toEqual([
        { reservation_key: 'voice-busy', minutes: 2 }
      ]);
    } finally {
      db.close();
    }
  } finally {
    warning.mockRestore();
    write.mockRestore();
  }
});

test('rejects a journal directory that is open to other accounts', async () => {
  chmodSync(directory, 0o755);
  const journal = new VoiceQuotaJournal(
    {
      recoverVoiceQuotaStart,
      getVoiceQuotaReservation,
      commitQuotaUsage: async () => {
        throw new Error('unexpected settlement');
      }
    },
    'app',
    database,
    directory
  );
  await expect(journal.assertReady()).rejects.toThrow('must be private');
});

test('a failed identity read blocks voice until a later refresh succeeds', async () => {
  let attempts = 0;
  const resolveDatabaseId = mock(async () => {
    if (++attempts === 1)
      throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    return database;
  });
  const journal = new VoiceQuotaJournal(
    {
      recoverVoiceQuotaStart,
      getVoiceQuotaReservation,
      commitQuotaUsage: async () => {
        throw new Error('unexpected settlement');
      }
    },
    'app',
    resolveDatabaseId,
    directory
  );

  await expect(journal.assertReady()).rejects.toThrow('connection refused');
  await expect(journal.assertReady()).resolves.toBeUndefined();
  expect(resolveDatabaseId).toHaveBeenCalledTimes(2);
});

test('scoped voice replay leaves other guild measurements and starts for the shared worker', async () => {
  const commitQuotaUsage = mock(async (key: string, minutes: number) => ({
    idempotencyKey: key,
    status: 'committed' as const,
    reservedAmount: 3,
    actualAmount: minutes,
    usageDate: '2026-01-01',
    idempotent: false
  }));
  const recover = mock(async (_key: string, _fallback: number) => true);
  const store = { commitQuotaUsage, recoverVoiceQuotaStart: recover, getVoiceQuotaReservation };
  const shared = new VoiceQuotaJournal(store, 'app', database, directory);
  const scope = new ScopedQuotaJournalReplay(
    async keys => new Set(keys.filter(key => key.startsWith('local-')))
  );
  for (const guild of ['local', 'foreign']) {
    shared.record(guild + '-measured', 2);
    shared.begin(guild + '-start');
    shared.cancel(guild + '-start');
  }
  await new VoiceQuotaJournal(store, 'app', database, directory, scope).flush();
  expect(commitQuotaUsage).toHaveBeenCalledTimes(1);
  expect(commitQuotaUsage).toHaveBeenCalledWith('local-measured', 2, 5_000);
  expect(recover.mock.calls).toEqual([['local-start', 0]]);
  await shared.flush();
  expect(commitQuotaUsage).toHaveBeenCalledWith('foreign-measured', 2, 5_000);
  expect(recover.mock.calls).toEqual([
    ['local-start', 0],
    ['foreign-start', 0]
  ]);
});

test('startup replay and admission wait for the same database identity lookup', async () => {
  const identity = Promise.withResolvers<string>();
  const resolveDatabaseId = mock(() => identity.promise);
  const journal = new VoiceQuotaJournal(
    { recoverVoiceQuotaStart, getVoiceQuotaReservation, commitQuotaUsage: mock() },
    'app',
    resolveDatabaseId,
    directory
  );
  const replay = journal.flush();
  const ready = journal.assertReady();
  identity.resolve(database);
  await Promise.all([ready, replay]);
  expect(resolveDatabaseId).toHaveBeenCalledTimes(1);
});

test('retains the measurement when the journal and database are temporarily unavailable', async () => {
  let databaseAvailable = false;
  const commit = mock(async (key: string, amount: number, _timeout?: number) => {
    if (!databaseAvailable) throw new Error('database unavailable');
    return {
      idempotencyKey: key,
      status: 'committed' as const,
      reservedAmount: 10,
      actualAmount: amount,
      usageDate: '2026-01-01',
      idempotent: false
    };
  });
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage: commit, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  await journal.assertReady();
  journal.begin('voice-reservation');
  journal.authorize('voice-reservation', 10);
  chmodSync(directory, 0o755);
  journal.record('voice-reservation', 2);
  await journal.flush();
  expect(commit).toHaveBeenCalledTimes(1);

  chmodSync(directory, 0o700);
  await journal.flush();
  expect(commit).toHaveBeenCalledTimes(2);
  databaseAvailable = true;
  const restarted = new VoiceQuotaJournal(
    { commitQuotaUsage: commit, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  await restarted.flush(Date.now() + 61_000);
  expect(commit.mock.calls[2]).toEqual(['voice-reservation', 2, 5_000]);
});

test('lease loss hands off only the measurement from this runtime’s admitted session', () => {
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage: mock(), recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  journal.begin('owned');
  journal.authorize('owned', 10);
  chmodSync(directory, 0o755);
  journal.record('unknown', 5);
  journal.record('owned', 2);
  const settle = mock();
  journal.finishOnLeaseLoss(settle);
  expect(settle.mock.calls).toEqual([[[['owned', 2]]]]);
});

test('lease loss includes measured sessions beyond the normal replay batch', () => {
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage: mock(), recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  const measurements = Array.from({ length: 26 }, (_, index): [string, number] => [
    `owned-${index}`,
    2
  ]);
  for (const [key] of measurements) journal.begin(key);
  chmodSync(directory, 0o755);
  for (const [key, amount] of measurements) journal.record(key, amount);
  const settle = mock();
  journal.finishOnLeaseLoss(settle);
  expect(settle.mock.calls).toEqual([[measurements]]);
});

test('an unwritable journal cannot override its first measurement with an unverified amount', async () => {
  const commitQuotaUsage = mock(async (key: string, amount: number) => ({
    idempotencyKey: key,
    status: 'committed' as const,
    reservedAmount: 10,
    actualAmount: amount,
    usageDate: '2026-01-01',
    idempotent: false
  }));
  const journal = new VoiceQuotaJournal(
    { commitQuotaUsage, recoverVoiceQuotaStart, getVoiceQuotaReservation },
    'app',
    database,
    directory
  );
  journal.record('existing', 2);
  chmodSync(directory, 0o755);
  journal.record('existing', 3);
  await journal.flush();
  expect(commitQuotaUsage).not.toHaveBeenCalled();
  chmodSync(directory, 0o700);
  await journal.flush();
  expect(commitQuotaUsage.mock.calls.map(([key, amount]) => [key, amount])).toEqual([
    ['existing', 2]
  ]);
});
