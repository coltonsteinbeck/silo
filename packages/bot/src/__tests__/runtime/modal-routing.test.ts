import { describe, expect, mock, test } from 'bun:test';
import type { ModalSubmitInteraction } from 'discord.js';
import type { AdminAdapter } from '../../database/admin-adapter';
import { handleModalSubmit } from '../../app';

describe('runtime feedback modal routing', () => {
  test('routes each registered feedback type to storage exactly once', async () => {
    for (const feedbackType of ['bug', 'feature', 'general', 'praise']) {
      const submitFeedback = mock(async () => {});
      const reply = mock(async () => {});
      const deferReply = mock(async () => {});
      const editReply = mock(async () => {});
      const interaction = {
        id: `interaction-${feedbackType}`,
        customId: `feedback_modal_${feedbackType}`,
        guildId: 'guild-a',
        user: { id: 'user-a', username: 'tester' },
        fields: {
          getTextInputValue: (id: string) =>
            id === 'feedback_content' ? 'Synthetic feedback content.' : ''
        },
        reply,
        deferReply,
        editReply
      } as unknown as ModalSubmitInteraction;
      await handleModalSubmit(interaction, { submitFeedback } as unknown as AdminAdapter);
      expect(submitFeedback).toHaveBeenCalledTimes(1);
      expect(submitFeedback).toHaveBeenCalledWith({
        interactionId: `interaction-${feedbackType}`,
        guildId: 'guild-a',
        userId: 'user-a',
        username: 'tester',
        feedbackType,
        content: 'Synthetic feedback content.',
        context: null
      });
      expect(deferReply).toHaveBeenCalledTimes(1);
      expect(editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Thank you') })
      );
    }
  });

  test('rejects unrelated or malformed feedback identifiers without storing', async () => {
    for (const customId of [
      'unrelated_modal',
      'feedback_modal_general_extra',
      'feedback_modal_unknown'
    ]) {
      const submitFeedback = mock(async () => {});
      const reply = mock(async () => {});
      await handleModalSubmit(
        { customId, reply } as unknown as ModalSubmitInteraction,
        { submitFeedback } as unknown as AdminAdapter
      );
      expect(submitFeedback).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'Unknown modal submission.' })
      );
    }
  });
});

test.each(['permission revoked', 'member left', 'runtime stopped'])(
  'prompt save is denied when %s during the last check',
  async change => {
    const member = { permissions: { has: () => true } };
    const controller = new AbortController();
    const cache = new Map([['user-a', member]]);
    let roleReads = 0;
    const deferReply = mock(async () => {});
    const fetchMember = mock(async () => {
      expect(deferReply).toHaveBeenCalledTimes(1);
      return member;
    });
    const readPrompt = mock(() => 'synthetic prompt');
    const setSystemPrompt = mock(async () => {});
    const reply = mock(async () => {});
    await handleModalSubmit(
      {
        customId: 'system_prompt_modal_voice:guild-a:user-a',
        guild: { id: 'guild-a', members: { fetch: fetchMember, cache } },
        user: { id: 'user-a' },
        fields: { getTextInputValue: readPrompt },
        deferReply,
        editReply: reply
      } as unknown as ModalSubmitInteraction,
      {
        getUserRole: async () => {
          if (++roleReads === 2) {
            if (change === 'member left') cache.delete('user-a');
            if (change === 'permission revoked')
              cache.set('user-a', { permissions: { has: () => false } });
            if (change === 'runtime stopped') controller.abort();
          }
          return { roleTier: 'admin' };
        },
        setSystemPrompt
      } as unknown as AdminAdapter,
      controller.signal
    );
    expect(fetchMember).toHaveBeenCalledWith({ user: 'user-a', force: true });
    expect(readPrompt).toHaveBeenCalledTimes(1);
    expect(fetchMember).toHaveBeenCalledTimes(2);
    expect(setSystemPrompt).not.toHaveBeenCalled();
    if (change === 'runtime stopped')
      expect(reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('stopped before saving') })
      );
    else
      expect(reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('current server admin') })
      );
  }
);

test('acknowledges before a slow feedback save and confirms only after it completes', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => {
    finish = resolve;
  });
  const submitFeedback = mock(() => pending);
  const deferReply = mock(async () => {});
  const editReply = mock(async () => {});
  const interaction = {
    id: 'interaction-bug',
    customId: 'feedback_modal_bug',
    guildId: 'guild-a',
    user: { id: 'user-a', username: 'tester' },
    fields: { getTextInputValue: () => 'Synthetic feedback' },
    deferReply,
    editReply,
    reply: mock(async () => {})
  } as unknown as ModalSubmitInteraction;
  const task = handleModalSubmit(interaction, { submitFeedback } as unknown as AdminAdapter);
  await Bun.sleep(0);
  expect(deferReply).toHaveBeenCalledTimes(1);
  expect(editReply).not.toHaveBeenCalled();
  finish();
  await task;
  expect(submitFeedback).toHaveBeenCalledTimes(1);
  expect(editReply).toHaveBeenCalledWith(
    expect.objectContaining({ content: expect.stringContaining('Thank you') })
  );
});

test('does not send a false save failure if the success acknowledgment expires', async () => {
  const submitFeedback = mock(async () => {});
  const reply = mock(async () => {
    throw new Error('expired interaction');
  });
  const editReply = mock(async () => {
    throw new Error('expired interaction');
  });
  const interaction = {
    id: 'interaction-bug',
    customId: 'feedback_modal_bug',
    guildId: 'guild-a',
    user: { id: 'user-a', username: 'tester' },
    fields: { getTextInputValue: () => 'Synthetic feedback' },
    deferReply: mock(async () => {}),
    editReply,
    reply
  } as unknown as ModalSubmitInteraction;
  await handleModalSubmit(interaction, { submitFeedback } as unknown as AdminAdapter).catch(
    () => {}
  );
  expect(submitFeedback).toHaveBeenCalledTimes(1);
  expect(reply).not.toHaveBeenCalled();
  expect(editReply).toHaveBeenCalledTimes(1);
});

test.each([
  'system_prompt_modal_text',
  'system_prompt_modal_voice:guild-a:user-b',
  'system_prompt_modal_text:guild-b:user-a'
])('rejects unbound or mismatched form %s before reading input', async customId => {
  const editReply = mock(async () => {});
  const read = mock();
  await handleModalSubmit(
    {
      customId,
      guild: { id: 'guild-a' },
      user: { id: 'user-a' },
      fields: { getTextInputValue: read },
      deferReply: async () => {},
      editReply
    } as never,
    {} as never
  );
  expect(editReply).toHaveBeenCalledWith(
    expect.objectContaining({ content: expect.stringContaining('Open a new form') })
  );
  expect(read).not.toHaveBeenCalled();
});
