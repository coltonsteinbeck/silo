import { RealtimeSession } from '../../voice/realtime-session';
import { withGuardrailQuota } from '../../middleware/auxiliary-quota';
import {
  resetGuardrailsRuntimeForTests,
  setGuardrailsRuntimeForTests
} from '../../security/openai-guardrails';
import { hashPrompt } from '../../security/prompt-policy';
import { afterEach, expect, mock, test } from 'bun:test';
import { handleModalSubmit, resolveRuntimePrompt } from '../../app';
import { initializeManagedGuildPolicyRegistry } from '../../security/guild-persona-policy';
import { managedPolicyFixture } from '../fixtures/guild-policy';

const guild = '1'.repeat(18);
const policy = {
  ...managedPolicyFixture,
  prompt: 'Synthetic managed prompt with safeguards.',
  promptWithoutContentSafeguards: 'Synthetic managed prompt without safeguards.'
};

afterEach(async () => {
  await initializeManagedGuildPolicyRegistry({ query: async () => ({ rows: [] }) } as never);
});

test.each([true, false])(
  'selects managed prompt for safeguards=value and ignores custom overrides [case %#]',
  async enabled => {
    const pool = {
      query: async (arg: unknown) =>
        typeof arg === 'string' ? { rows: [{ guild_id: guild, policy }] } : { rows: [{ enabled }] }
    };
    await initializeManagedGuildPolicyRegistry(pool as never);
    const result = await resolveRuntimePrompt(guild, {
      prompt: 'Synthetic custom override',
      enabled: true
    });
    expect(result.managedSafeguardsEnabled).toBe(enabled);
    expect(result.managedCustomPromptsDisabled).toBe(true);
    expect(result.promptPolicy.effectivePrompt).toBe(
      enabled ? policy.prompt : policy.promptWithoutContentSafeguards
    );
  }
);

test.each([true, false])(
  'opt-in selects approved text and restores the managed default (safeguards=value) [case %#]',
  async enabled => {
    const pool = {
      query: async (arg: unknown) =>
        typeof arg === 'string'
          ? { rows: [{ guild_id: guild, policy: { ...policy, customPromptsDisabled: false } }] }
          : { rows: [{ enabled }] }
    };
    await initializeManagedGuildPolicyRegistry(pool as never);
    const prompt = 'Answer like a lighthouse keeper.';
    const previous = process.env.SAFETY_ALLOWED_PROMPT_HASHES;
    try {
      process.env.SAFETY_ALLOWED_PROMPT_HASHES = hashPrompt(prompt);
      const custom = await resolveRuntimePrompt(guild, { prompt, enabled: true });
      expect(custom.promptPolicy.effectivePrompt).toBe(prompt);
      expect(custom.promptPolicy.promptHash).toBe(hashPrompt(prompt));
      expect(custom.managedSafeguardsEnabled).toBe(enabled);
      for (const setting of [
        { prompt, enabled: false },
        { prompt: null, enabled: true },
        { prompt: 'Unapproved alternative', enabled: true }
      ]) {
        const result = await resolveRuntimePrompt(guild, setting);
        expect(result.promptPolicy.effectivePrompt).toBe(
          enabled ? policy.prompt : policy.promptWithoutContentSafeguards
        );
      }
      const other = await resolveRuntimePrompt('2'.repeat(18), { prompt: null, enabled: true });
      expect(other.promptPolicy.effectivePrompt).not.toContain('Synthetic managed');
      expect(other.managedSafeguardsEnabled).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SAFETY_ALLOWED_PROMPT_HASHES;
      else process.env.SAFETY_ALLOWED_PROMPT_HASHES = previous;
    }
  }
);

test('only the designated managed guild can approve its selected prompts with safeguards off', async () => {
  const other = '2'.repeat(18);
  const oldGuardrails = process.env.OPENAI_GUARDRAILS_ENABLED;
  const oldKey = process.env.OPENAI_API_KEY;
  const previous = process.env.MANAGED_TEXT_PROMPT_GUILD_ID;
  const previousVoice = process.env.MANAGED_VOICE_PROMPT_GUILD_ID;
  delete process.env.MANAGED_VOICE_PROMPT_GUILD_ID;
  const hashes = process.env.SAFETY_ALLOWED_PROMPT_HASHES;
  let enabled: unknown = false;
  let locked = false;
  let reenableAfterRead = false;
  const pool = {
    query: async (q: unknown) => {
      if (typeof q === 'string')
        return {
          rows: [guild, other].map(guild_id => ({
            guild_id,
            policy: { ...policy, customPromptsDisabled: locked }
          }))
        };
      if (enabled === 'error') throw Error('unavailable');
      const current = enabled;
      if (reenableAfterRead) enabled = true;
      return { rows: [{ enabled: current }] };
    }
  };
  const prompt = 'Answer in precise, short sentences.';
  const member = { permissions: { has: () => true } };
  const write = mock(async () => {});
  const reply = mock(async () => {});
  const submit = async (id: string, kind = 'text') =>
    handleModalSubmit(
      {
        customId: `system_prompt_modal_${kind}:${id}:admin`,
        guildId: id,
        guild: { id, members: { fetch: async () => member, cache: new Map([['admin', member]]) } },
        user: { id: 'admin' },
        fields: { getTextInputValue: () => prompt },
        deferReply: async () => {},
        editReply: reply
      } as never,
      { getUserRole: async () => ({ roleTier: 'admin' }), setSystemPrompt: write } as never
    );
  const resolve = async (id: string) =>
    (await resolveRuntimePrompt(id, { prompt, enabled: true })).promptPolicy;
  const guard = mock(async () => {
    throw Error('offline validation unavailable');
  });
  try {
    process.env.MANAGED_TEXT_PROMPT_GUILD_ID = guild;
    process.env.SAFETY_ALLOWED_PROMPT_HASHES = hashPrompt('another prompt');
    await initializeManagedGuildPolicyRegistry(pool as never);
    process.env.OPENAI_GUARDRAILS_ENABLED = 'true';
    process.env.OPENAI_API_KEY = 'offline';
    resetGuardrailsRuntimeForTests();
    setGuardrailsRuntimeForTests({ module: { runGuardrails: guard } });
    await withGuardrailQuota(
      () => undefined,
      () => submit(guild)
    );
    expect(write).toHaveBeenCalledWith(
      guild,
      prompt,
      expect.objectContaining({ enabled: true, forVoice: false })
    );
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Saved · Enabled by server policy')
      })
    );
    expect((await resolve(guild)).effectivePrompt).toBe(prompt);
    expect(guard).not.toHaveBeenCalled();
    expect(
      (await resolveRuntimePrompt(guild, { prompt, enabled: false })).promptPolicy.effectivePrompt
    ).toBe(policy.promptWithoutContentSafeguards);
    await submit(guild, 'voice');
    expect(write).toHaveBeenCalledTimes(1);
    process.env.MANAGED_VOICE_PROMPT_GUILD_ID = guild;
    await submit(other, 'voice');
    expect(write).toHaveBeenCalledTimes(1);
    await submit(guild, 'voice');
    expect(write).toHaveBeenLastCalledWith(
      guild,
      prompt,
      expect.objectContaining({ enabled: true, forVoice: true })
    );
    const session = new RealtimeSession('offline', 'admin', {
      guildId: guild,
      managedVoicePrompt: prompt
    });
    const sent: string[] = [];
    const transport = session as unknown as {
      send: (value: { session: { instructions: string } }) => void;
      refreshManagedInstructions: (protectedMode: boolean) => void;
    };
    transport.send = value => sent.push(value.session.instructions);
    transport.refreshManagedInstructions(false);
    transport.refreshManagedInstructions(true);
    expect(sent[0]).toContain(prompt);
    expect(sent[1]).toContain(policy.prompt);
    expect(sent[1]).not.toContain(prompt);
    expect(guard).not.toHaveBeenCalled();
    write.mockClear();
    for (enabled of [true, null, 'false', 'error']) {
      await submit(guild, 'voice');
      expect(write).not.toHaveBeenCalled();
    }
    enabled = false;
    reenableAfterRead = true;
    await submit(guild);
    expect(reply).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Server policy changed') })
    );
    expect(write).not.toHaveBeenCalled();
    reenableAfterRead = false;
    enabled = false;
    await withGuardrailQuota(
      () => undefined,
      () => submit(other)
    );
    expect(reply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('safety systems are unavailable')
      })
    );
    expect(write).not.toHaveBeenCalled();
    expect((await resolve(other)).usedCustomPrompt).toBe(false);
    expect(guard).toHaveBeenCalled();
    delete process.env.MANAGED_TEXT_PROMPT_GUILD_ID;
    expect((await resolve(guild)).usedCustomPrompt).toBe(false);
    process.env.MANAGED_TEXT_PROMPT_GUILD_ID = guild;
    for (enabled of [true, null, 'false', 'error'])
      expect((await resolve(guild)).usedCustomPrompt).toBe(false);
    enabled = false;
    locked = true;
    await initializeManagedGuildPolicyRegistry(pool as never);
    await submit(guild);
    expect(write).not.toHaveBeenCalled();
    expect((await resolve(guild)).usedCustomPrompt).toBe(false);
  } finally {
    resetGuardrailsRuntimeForTests();
    if (oldGuardrails === undefined) delete process.env.OPENAI_GUARDRAILS_ENABLED;
    else process.env.OPENAI_GUARDRAILS_ENABLED = oldGuardrails;
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldKey;
    if (previous === undefined) delete process.env.MANAGED_TEXT_PROMPT_GUILD_ID;
    else process.env.MANAGED_TEXT_PROMPT_GUILD_ID = previous;
    if (previousVoice === undefined) delete process.env.MANAGED_VOICE_PROMPT_GUILD_ID;
    else process.env.MANAGED_VOICE_PROMPT_GUILD_ID = previousVoice;
    if (hashes === undefined) delete process.env.SAFETY_ALLOWED_PROMPT_HASHES;
    else process.env.SAFETY_ALLOWED_PROMPT_HASHES = hashes;
  }
});

test.each(['administrator revoked', 'member left'])(
  'denies a managed text save when %s during the final policy lookup',
  async change => {
    const previous = process.env.MANAGED_TEXT_PROMPT_GUILD_ID;
    const member = { permissions: { has: () => true } };
    const cache = new Map([['admin', member]]);
    const setSystemPrompt = mock(async () => {});
    const editReply = mock(async () => {});
    let reads = 0;
    const pool = {
      query: async (query: unknown) => {
        if (typeof query === 'string')
          return {
            rows: [{ guild_id: guild, policy: { ...policy, customPromptsDisabled: false } }]
          };
        if (++reads === 2) {
          if (change === 'member left') cache.delete('admin');
          else cache.set('admin', { permissions: { has: () => false } });
        }
        return { rows: [{ enabled: false }] };
      }
    };
    try {
      process.env.MANAGED_TEXT_PROMPT_GUILD_ID = guild;
      await initializeManagedGuildPolicyRegistry(pool as never);
      await handleModalSubmit(
        {
          customId: `system_prompt_modal_text:${guild}:admin`,
          guildId: guild,
          guild: { id: guild, members: { fetch: async () => member, cache } },
          user: { id: 'admin' },
          fields: { getTextInputValue: () => 'Keep replies brief.' },
          deferReply: async () => {},
          editReply
        } as never,
        { getUserRole: async () => ({ roleTier: 'admin' }), setSystemPrompt } as never
      );
      expect(reads).toBe(2);
      expect(setSystemPrompt).not.toHaveBeenCalled();
      expect(editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('current server admin') })
      );
    } finally {
      if (previous === undefined) delete process.env.MANAGED_TEXT_PROMPT_GUILD_ID;
      else process.env.MANAGED_TEXT_PROMPT_GUILD_ID = previous;
    }
  }
);
