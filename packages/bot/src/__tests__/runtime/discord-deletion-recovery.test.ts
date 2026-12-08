import { expect, mock, test } from 'bun:test';
import { DiscordDeletionRecovery } from '../../runtime/discord-deletion-recovery';

const ids = ['1', '2', '3'].map(digit => digit.repeat(18));

function fixture() {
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
  const discard = mock((_reason: string, _count: number) => {});
  const worker = () =>
    new DiscordDeletionRecovery(
      {
        stageDiscordMessageDeletions: stage,
        listPendingDiscordMessageDeletions: list,
        forgetConversationMessages: conversation
      },
      { forgetSource: community },
      guild => held && guild === 'guild',
      async () => held,
      report,
      discard
    );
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
    discard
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
  f.failures.clear();
  await worker.reconcile('guild');
  expect(f.stage).toHaveBeenCalledTimes(2);
  expect(f.conversation).toHaveBeenCalledTimes(1);
  expect(f.community).toHaveBeenCalledTimes(1);
  expect(f.discard).not.toHaveBeenCalled();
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

test('bounds undurable work and counts overflow and shutdown losses', async () => {
  const f = fixture();
  f.failures.add('stage');
  const worker = f.worker();
  await worker.deleteMessages('other guild', 'channel', [ids[0]!]);
  expect(f.stage).not.toHaveBeenCalled();
  await worker.deleteMessages(
    'guild',
    'channel',
    Array.from({ length: 1001 }, (_, index) => String(index))
  );
  expect(f.discard.mock.calls).toEqual([['capacity', 1]]);
  worker.stop();
  expect(f.discard.mock.calls).toEqual([
    ['capacity', 1],
    ['shutdown', 1000]
  ]);
});
