import { Events, type Client } from 'discord.js';

export type PromptFallbackNoticeReason =
  'allowlist_required' | 'hash_not_allowlisted' | 'validation_rejected' | 'guardrails_rejected';

const COOLDOWN_MS = 30 * 60 * 1000;

export function promptFallbackState(client: Client) {
  const notices = new Map<string, { emittedAt: number; reason: PromptFallbackNoticeReason }>();
  const audited = new Set<string>();

  client.on(Events.GuildDelete, guild => {
    notices.delete(guild.id);
    audited.delete(guild.id);
  });

  return {
    shouldNotify(guildId: string, reason: PromptFallbackNoticeReason, now = Date.now()) {
      const last = notices.get(guildId);
      if (last?.reason === reason && now - last.emittedAt < COOLDOWN_MS) return false;
      notices.set(guildId, { emittedAt: now, reason });
      return true;
    },
    shouldAudit(guildId: string) {
      if (audited.has(guildId)) return false;
      audited.add(guildId);
      return true;
    }
  };
}
