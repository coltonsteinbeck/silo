import { expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdminAdapter } from '../../database/admin-adapter';
import { openLocalQuotaJournal } from '../../database/local-quota-journal';
import { ImageQuotaJournal } from '../../middleware/image-quota-journal';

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
    const original = new ImageQuotaJournal(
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
    const restarted = new ImageQuotaJournal(store, 'app', identity, directory);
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
