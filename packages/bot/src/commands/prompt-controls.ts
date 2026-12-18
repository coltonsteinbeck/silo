import { resolveManagedGuildPersonaPolicy } from '../security/guild-persona-policy';
import { areGuildSafeguardsEnabled } from '../security/guild-safeguards';
import { deploymentDetector } from '../security/deployment';
import { resolvePromptPolicy } from '../security/prompt-policy';
import { systemPromptManager } from '../security/system-prompt';

export function promptModalId(guildId: string, userId: string, voice: boolean) {
  return `system_prompt_modal_${voice ? 'voice' : 'text'}:${guildId}:${userId}`;
}

export function promptLock(guildId: string, voice: boolean) {
  const policy = resolveManagedGuildPersonaPolicy(guildId);
  if (policy?.customPromptsDisabled || (voice && policy))
    return 'Managed policy controls this prompt. Server overrides are unavailable.';
  return null;
}

export function isManagedTextTarget(guildId: string) {
  return (
    guildId === process.env.MANAGED_TEXT_PROMPT_GUILD_ID &&
    resolveManagedGuildPersonaPolicy(guildId)?.customPromptsDisabled === false
  );
}

export async function usesManagedTextApproval(guildId: string, voice: boolean) {
  return !voice && isManagedTextTarget(guildId) && !(await areGuildSafeguardsEnabled(guildId));
}

export function promptStatus(prompt: string, enabled: boolean, managedText = false) {
  if (!enabled) return 'Saved · Disabled';
  const { sanitizedPrompt } = systemPromptManager.validatePrompt(prompt, managedText);
  if (!sanitizedPrompt) return 'Saved · Inactive (validation failed)';
  if (managedText) return 'Saved · Enabled by server policy';
  try {
    const policy = resolvePromptPolicy({
      customPrompt: sanitizedPrompt,
      defaultPrompt: '',
      allowedPromptHashesRaw: process.env.SAFETY_ALLOWED_PROMPT_HASHES,
      requireCustomPromptAllowlist: deploymentDetector.getConfig().isProduction
    });
    return policy.usedCustomPrompt
      ? 'Saved · Enabled, subject to runtime safety checks'
      : 'Saved · Inactive (approval required)';
  } catch {
    return 'Saved · Unable to verify prompt approval';
  }
}
