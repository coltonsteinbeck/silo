import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, mock, test } from 'bun:test';
import {
  DiscordDeletionRecovery,
  openDeletionJournal
} from '../../runtime/discord-deletion-recovery';

const ids = ['1', '2', '3'].map(digit => digit.repeat(18));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'silo-deletion-test-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const persisted = new Map<
    string,
    {
      guild_id: string;
      channel_id: string;
      message_id: string;
      conversation_pending: boolean;
      community_pending: boolean;
    }
  >();
  let held = true;
  const failures = new Set<string>();
  const stage = mock(async (guild: string, channel: string, messages: string[]) => {
    if (failures.has('stage')) throw new Error('fixture store unavailable');
    const staged: string[] = [];
    for (const id of messages) {
      if (persisted.has(id)) continue;
      staged.push(id);
      persisted.set(id, {
        guild_id: guild,
        channel_id: channel,
        message_id: id,
        conversation_pending: true,
        community_pending: true
      });
    }
    return staged;
  });
  const list = mock(async (guild?: string) =>
    [...persisted.values()]
      .filter(row => !guild || row.guild_id === guild)
      .filter(row => row.conversation_pending || row.community_pending)
      .map(row => ({ ...row }))
  );
  const conversation = mock(async (_guild: string, _channel: string, messages: string[]) => {
    if (failures.has('conversation')) throw new Error('fixture conversation write failed');
    for (const id of messages) persisted.get(id)!.conversation_pending = false;
  });
  const community = mock(async ({ messageId }: { messageId: string }) => {
    if (failures.has(messageId)) throw new Error('fixture source write failed');
    persisted.get(messageId)!.community_pending = false;
  });
  const report = mock(() => {});
  const worker = (app = 'app', database = 'db', verify = async () => held) => {
    const instance = new DiscordDeletionRecovery(
      {
        stageDiscordMessageDeletions: stage,
        listPendingDiscordMessageDeletions: list,
        forgetConversationMessages: conversation
      },
      { forgetSource: community },
      guild => held && guild === 'guild',
      verify,
      report,
      openDeletionJournal(app, database, directory)
    );
    cleanups.push(() => instance.stop());
    return instance;
  };
  return {
    worker,
    persisted,
    failures,
    loseLease: () => {
      held = false;
    },
    stage,
    list,
    conversation,
    community,
    report,
    directory
  };
}

test('single deletion replays only the failed store in a fresh worker', async () => {
  const f = fixture();
  f.failures.add('conversation');
  await f.worker().deleteMessages('guild', 'channel', [ids[0]!]);
  expect(f.persisted.get(ids[0]!)).toMatchObject({
    conversation_pending: true,
    community_pending: false
  });
  f.failures.clear();
  await f.worker().reconcile('guild');
  expect(f.conversation).toHaveBeenCalledTimes(2);
  expect(f.community).toHaveBeenCalledTimes(1);
  expect(f.persisted.get(ids[0]!)).toMatchObject({
    conversation_pending: false,
    community_pending: false
  });
});

test('bulk deletion retains only the failing community identifier', async () => {
  const f = fixture();
  f.failures.add(ids[1]!);
  const worker = f.worker();
  await worker.deleteMessages('guild', 'channel', ids);
  expect(f.conversation.mock.calls).toEqual([['guild', 'channel', ids]]);
  expect(
    [...f.persisted.values()].filter(row => row.community_pending).map(row => row.message_id)
  ).toEqual([ids[1]!]);
  f.failures.clear();
  await worker.reconcile('guild');
  expect(f.conversation).toHaveBeenCalledTimes(1);
  expect(f.community.mock.calls.map(([source]) => source.messageId)).toEqual([...ids, ids[1]!]);
});

test('holds identifiers when PostgreSQL cannot stage them and recovers after the outage', async () => {
  const f = fixture();
  const worker = f.worker();
  f.failures.add('stage');
  await worker.deleteMessages('guild', 'channel', [ids[0]!]);
  expect(f.conversation).not.toHaveBeenCalled();
  expect(f.community).not.toHaveBeenCalled();
  worker.stop();
  f.failures.clear();
  await f.worker().reconcile('guild');
  expect(f.stage).toHaveBeenCalledTimes(2);
  expect(f.conversation).toHaveBeenCalledTimes(1);
  expect(f.community).toHaveBeenCalledTimes(1);
  expect(f.report).toHaveBeenCalledTimes(1);
});

test('stops further bulk writes on lease loss and leaves durable work for reconciliation', async () => {
  const f = fixture();
  f.community.mockImplementationOnce(async () => f.loseLease());
  const worker = f.worker();
  await worker.deleteMessages('guild', 'channel', ids);
  await worker.reconcile('guild');
  expect(f.community).toHaveBeenCalledTimes(1);
  expect(f.list).not.toHaveBeenCalled();
  expect(f.persisted.get(ids[1]!)).toMatchObject({ community_pending: true });
});

test('scopes durable work by application, database and guild before replay', async () => {
  const f = fixture();
  const first = f.worker('app', 'db', async () => false);
  await first.deleteMessages('other guild', 'channel', ids);
  await first.deleteMessages('guild', 'channel', ids);
  first.stop();
  expect(f.stage).not.toHaveBeenCalled();
  await f.worker('other-app').reconcile();
  await f.worker('app', 'other-db').reconcile();
  const second = f.worker();
  await second.reconcile('other guild');
  expect(f.stage).not.toHaveBeenCalled();
  await second.reconcile('guild');
  expect(new Set(f.persisted.keys())).toEqual(new Set(ids));
  expect(f.stage).toHaveBeenCalledTimes(ids.length);
  await second.reconcile();
  expect(f.stage).toHaveBeenCalledTimes(ids.length);
});

test('pages the disk queue beyond the old memory limit and deduplicates redelivery', async () => {
  const f = fixture();
  const worker = f.worker('app', 'db', async () => false);
  const messages = Array.from({ length: 1001 }, (_, i) => String(100000 + i));
  await worker.deleteMessages('guild', 'channel', messages);
  await worker.deleteMessages('guild', 'channel', messages);
  worker.stop();
  const replay = f.worker();
  for (let page = 0; page < 11; page++) await replay.reconcile('guild');
  expect(f.stage).toHaveBeenCalledTimes(messages.length);
  expect(f.persisted.size).toBe(messages.length);
  expect(statSync(f.directory).mode & 0o077).toBe(0);
});
