import { PermissionsBitField, PermissionFlagsBits as Bits } from 'discord.js';
import { expect, mock, test } from 'bun:test';
import type { Message } from 'discord.js';
import {
  deliverAssistantReply,
  discordDenied,
  replyDenied
} from '../../services/assistant-delivery';

test('a cancelled final reply never starts a Discord send', () => {
  const controller = new AbortController();
  controller.abort(new Error('cancelled before delivery'));
  const reply = mock(async () => ({ id: 'must-not-send' }));
  expect(() =>
    deliverAssistantReply(
      { reply } as unknown as Pick<Message, 'reply'>,
      'Late content',
      [],
      controller.signal
    )
  ).toThrow('cancelled before delivery');
  expect(reply).not.toHaveBeenCalled();
});

test('delivers the approved text once with mention parsing disabled and propagates transport failure', async () => {
  const sent = { id: 'delivered-message' };
  const reply = mock(async () => sent);
  const transport = { reply } as unknown as Pick<Message, 'reply'>;
  expect((await deliverAssistantReply(transport, 'Approved reply')).id).toBe(sent.id);
  expect(reply).toHaveBeenCalledTimes(1);
  expect(reply).toHaveBeenCalledWith({
    content: 'Approved reply',
    files: [],
    allowedMentions: { repliedUser: false, parse: [] }
  });
  const rejected = {
    reply: mock(async () => {
      throw new Error('delivery failed');
    })
  } as unknown as Pick<Message, 'reply'>;
  await expect(deliverAssistantReply(rejected, 'Approved reply')).rejects.toThrow(
    'delivery failed'
  );
  expect(rejected.reply).toHaveBeenCalledTimes(1);
});

test('only definite destination denials block replies', () => {
  const allowed = new PermissionsBitField([
    Bits.ViewChannel,
    Bits.ReadMessageHistory,
    Bits.SendMessages
  ]);
  const destination = (isThread: boolean, permissions: PermissionsBitField | null) =>
    ({
      guild: { members: { me: {} } },
      channel: { isThread: () => isThread, permissionsFor: () => permissions }
    }) as unknown as Message;
  expect(replyDenied(destination(false, allowed))).toBe(false);
  expect(replyDenied(destination(false, allowed), true)).toBe(true);
  expect(replyDenied(destination(true, allowed))).toBe(true);
  allowed.remove(Bits.SendMessages).add(Bits.SendMessagesInThreads, Bits.AttachFiles);
  expect(replyDenied(destination(true, allowed), true)).toBe(false);
  expect(replyDenied(destination(false, allowed))).toBe(true);
  expect(replyDenied(destination(true, null))).toBe(false);
  expect(replyDenied({ guild: null } as Message)).toBe(false);
  expect(discordDenied(Object.assign(new Error(), { code: 50013 }))).toBe(true);
  expect(discordDenied(new Error('unknown'))).toBe(false);
});

test('a deadline before dispatch skips delivery but a transport timeout is ambiguous', async () => {
  const { observeReply } = await import('../../telemetry/reply-outcome');
  const { createTimedAbortSignal } = await import('../../runtime/abort-signals');
  const events: unknown[] = [];
  const report = async (event: unknown) => {
    events.push(event);
  };
  const send = mock(async () => {
    throw new globalThis.DOMException('transport', 'TimeoutError');
  });
  await expect(observeReply('delivery', report, send, createTimedAbortSignal(0))).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  await expect(observeReply('delivery', report, send)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  expect(events).toMatchObject([
    { outcome: 'skipped', category: 'cancelled' },
    { outcome: 'unknown', category: 'transport' }
  ]);
});
