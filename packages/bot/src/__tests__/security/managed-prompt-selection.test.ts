import { afterEach, expect, test } from 'bun:test';
import { resolveRuntimePrompt } from '../../app';
import { initializeManagedGuildPolicyRegistry } from '../../security/guild-persona-policy';
import { managedPolicyFixture } from '../fixtures/guild-policy';

const guild = '123456789012345678';
const policy = {
  ...managedPolicyFixture,
  prompt: 'Synthetic managed prompt with safeguards.',
  promptWithoutContentSafeguards: 'Synthetic managed prompt without safeguards.'
};

afterEach(async () => {
  await initializeManagedGuildPolicyRegistry({ query: async () => ({ rows: [] }) } as never);
});

test.each([true, false])(
  'selects managed prompt for safeguards=%s and ignores custom overrides',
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
