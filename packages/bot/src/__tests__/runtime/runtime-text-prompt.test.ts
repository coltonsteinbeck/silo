import { afterEach, expect, mock, test } from 'bun:test';
import { readRuntimeTextPrompt, resolveRuntimePrompt } from '../../app';
import { AdminAdapter } from '../../database/admin-adapter';
import { initializeManagedGuildPolicyRegistry } from '../../security/guild-persona-policy';
import { hashPrompt } from '../../security/prompt-policy';
import { managedPolicyFixture } from '../fixtures/guild-policy';

const guild = '1'.repeat(18);
const policy = { ...managedPolicyFixture, promptWithoutContentSafeguards: 'Alternate caretaker.' };
const load = (locked: boolean, safeguards = async () => true) =>
  initializeManagedGuildPolicyRegistry({
    query: async (sql: unknown) =>
      typeof sql === 'string'
        ? { rows: [{ guild_id: guild, policy: { ...policy, customPromptsDisabled: locked } }] }
        : { rows: [{ enabled: await safeguards() }] }
  } as never);

afterEach(async () => {
  await initializeManagedGuildPolicyRegistry({ query: async () => ({ rows: [] }) } as never);
});

test('locked text prompts skip settings, preserve the missing-row hash and still check each safeguard', async () => {
  const safeguards = mock(async () => true);
  await load(true, safeguards);
  const query = mock(async (): Promise<{ rows: object[] }> => {
    throw new Error('settings unavailable');
  }).mockResolvedValueOnce({ rows: [] });
  const adapter = new AdminAdapter({ query } as never);
  const previous = (await adapter.getServerRuntimeConfig(guild)).systemPrompt;
  expect(previous).toEqual({ prompt: null, enabled: true });
  const baseline = await resolveRuntimePrompt(guild, previous);
  const state = await readRuntimeTextPrompt(adapter, guild);
  expect(state).toEqual({ prompt: null, enabled: false });
  const current = await resolveRuntimePrompt(guild, state);
  expect(current.promptPolicy).toEqual(baseline.promptPolicy);
  expect(current.effectivePromptEnabled).toBe(false);
  safeguards.mockResolvedValueOnce(false);
  expect((await resolveRuntimePrompt(guild, state)).promptPolicy.promptHash).toBe(
    hashPrompt(policy.promptWithoutContentSafeguards)
  );
  safeguards.mockRejectedValueOnce(new Error('policy offline'));
  expect((await resolveRuntimePrompt(guild, state)).promptPolicy.promptHash).toBe(
    hashPrompt(policy.prompt)
  );
  expect(safeguards).toHaveBeenCalledTimes(4);
  expect(query).toHaveBeenCalledTimes(1);
});

test('an in-flight text read cannot reveal an override after a managed policy change', async () => {
  await load(false);
  const pending = Promise.withResolvers<{ rows: object[] }>();
  const query = mock(async () => pending.promise);
  const adapter = new AdminAdapter({ query } as never);
  const read = readRuntimeTextPrompt(adapter, guild);
  expect(query).toHaveBeenCalledTimes(1);
  await load(true);
  pending.resolve({ rows: [{ system_prompt: 'Private override', system_prompt_enabled: true }] });
  const state = await read;
  expect(state).toEqual({ prompt: null, enabled: false });
  expect((await resolveRuntimePrompt(guild, state)).promptPolicy.promptHash).toBe(
    hashPrompt(policy.prompt)
  );
});

test('permitted prompts follow saved text and setting changes without inheriting voice or hiding outages', async () => {
  await load(true);
  const text = 'Provide concise answers.';
  const row = {
    system_prompt: text,
    voice_system_prompt: 'Voice only',
    system_prompt_enabled: true
  };
  const query = mock(async () => ({ rows: [row] }));
  const adapter = new AdminAdapter({ query } as never);
  expect((await readRuntimeTextPrompt(adapter, guild)).enabled).toBe(false);
  await load(false);
  const previous = process.env.SAFETY_ALLOWED_PROMPT_HASHES;
  try {
    process.env.SAFETY_ALLOWED_PROMPT_HASHES = hashPrompt(text);
    const resolve = async () =>
      (await resolveRuntimePrompt(guild, await readRuntimeTextPrompt(adapter, guild))).promptPolicy;
    expect((await resolve()).promptHash).toBe(hashPrompt(text));
    row.system_prompt_enabled = false;
    expect((await resolve()).promptHash).toBe(hashPrompt(policy.prompt));
    row.system_prompt_enabled = true;
    row.system_prompt = '';
    expect((await resolve()).promptHash).toBe(hashPrompt(policy.prompt));
    query.mockRejectedValueOnce(new Error('settings unavailable'));
    await expect(readRuntimeTextPrompt(adapter, guild)).rejects.toThrow('settings unavailable');
    expect(query).toHaveBeenCalledTimes(4);
  } finally {
    if (previous === undefined) delete process.env.SAFETY_ALLOWED_PROMPT_HASHES;
    else process.env.SAFETY_ALLOWED_PROMPT_HASHES = previous;
  }
});
