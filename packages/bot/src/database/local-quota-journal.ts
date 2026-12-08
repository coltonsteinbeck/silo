import { Database } from 'bun:sqlite';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';

export function isRetryableQuotaJournalError(error: unknown): boolean {
  const code = typeof error === 'object' && error && 'code' in error ? error.code : undefined;
  return (
    code === 'EIO' ||
    (typeof code === 'string' && /^SQLITE_(?:BUSY|LOCKED|FULL|IOERR)(?:_|$)/.test(code))
  );
}

export function retryQuotaJournalWrites(deadline: number, attempt: () => boolean): void {
  while (performance.now() < deadline && attempt()) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    Bun.sleepSync(Math.min(5, remaining));
  }
}

/** Pages shared journals without changing entries reserved for a different guild. */
export class ScopedQuotaJournalReplay {
  private readonly cursors = new Map<string, string>();

  constructor(private readonly lookup: (keys: string[]) => Promise<Set<string>>) {}

  hasMore(source: string): boolean {
    return this.cursors.has(source);
  }

  async page<T>(
    source: string,
    load: (after: string, limit: number) => T[],
    key: (row: T) => string,
    limit: number
  ): Promise<T[]> {
    const scanLimit = limit * 4;
    const candidates = load(this.cursors.get(source) ?? '', scanLimit);
    if (!candidates.length) {
      this.cursors.delete(source);
      return [];
    }
    const visible = await this.lookup(candidates.map(key));
    const selected: T[] = [];
    let index = 0;
    for (; index < candidates.length; index++) {
      const row = candidates[index]!;
      if (visible.has(key(row))) selected.push(row);
      if (selected.length === limit) break;
    }
    if (index + 1 < candidates.length || candidates.length === scanLimit) {
      this.cursors.set(source, key(candidates[Math.min(index, candidates.length - 1)]!));
    } else {
      this.cursors.delete(source);
    }
    return selected;
  }
}

export function localJournalPath(
  applicationId: string,
  databaseId: string,
  prefix = '',
  directory = process.env.SILO_VOICE_QUOTA_DIRECTORY ??
    join(homedir(), '.local', 'state', 'silo', 'voice-quota')
): string {
  const namespace = createHash('sha256')
    .update(JSON.stringify([applicationId, databaseId]))
    .digest('hex');
  return join(directory, `${prefix}${namespace}.sqlite`);
}

export function openLocalQuotaJournal(path: string, waitForWriter = true): Database {
  const directory = dirname(path);
  if (!isAbsolute(directory)) throw new Error('Quota journal directory must be absolute');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(directory);
  if (
    !metadata.isDirectory() ||
    metadata.uid !== process.getuid?.() ||
    (metadata.mode & 0o077) !== 0
  ) {
    throw new Error('Quota journal directory must be private to the bot account');
  }
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.uid !== metadata.uid)) {
    throw new Error('Quota journal must be a regular file owned by the bot account');
  }
  const db = new Database(path, { strict: true });
  try {
    chmodSync(path, 0o600);
    db.exec(waitForWriter ? 'PRAGMA busy_timeout = 1000' : 'PRAGMA busy_timeout = 0');
    const mode = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode = WAL').get();
    if (mode?.journal_mode !== 'wal') throw new Error('Quota journal requires WAL support');
    // A terminal measurement must survive process exit before the PostgreSQL write.
    db.exec('PRAGMA synchronous = FULL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
