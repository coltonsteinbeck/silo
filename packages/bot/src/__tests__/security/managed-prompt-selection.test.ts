import { hashPrompt } from '../../security/prompt-policy';
import { afterEach, expect, test } from 'bun:test';
import { resolveRuntimePrompt } from '../../app';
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

test.each([true, false])(
  'opt-in selects approved text and restores the managed default (safeguards=%s)',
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
