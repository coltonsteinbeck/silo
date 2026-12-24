import {
  GuildMember,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type ModalSubmitInteraction
} from 'discord.js';
import type { QuotaMiddleware } from '../middleware/quota';

import type { AdminAdapter } from '../database/admin-adapter';
import { screenExternalUrl, type UrlPolicyOptions } from '../services/url-context';

export interface MediaUrlSecurityOptions {
  policy?: UrlPolicyOptions;
  adminDb?: AdminAdapter;
}

export async function screenMediaReference(
  interaction: ChatInputCommandInteraction,
  url: string,
  security?: MediaUrlSecurityOptions
) {
  const screening = await screenExternalUrl(url, { policy: security?.policy });
  if (security?.adminDb && interaction.guildId) {
    await security.adminDb.logUrlSecurityEvent({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      channelId: interaction.channelId,
      url,
      domain: screening.domain,
      action: screening.allowed ? 'allowed' : 'blocked',
      reason: screening.reason
    });
  }
  return screening;
}

type MediaInteraction = ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction;
export class MediaQuotaDeniedError extends Error {}

export async function executeCommandMedia<T>(
  interaction: MediaInteraction,
  quota: QuotaMiddleware | undefined,
  usageType: 'images' | 'video_tokens',
  amount: number,
  signal: AbortSignal,
  execute: () => Promise<T>,
  prepare?: () => Promise<() => Promise<T>>,
  onResult?: (value: T) => void
): Promise<T> {
  signal.throwIfAborted();
  if (
    !quota ||
    !interaction.guildId ||
    !(interaction.member instanceof GuildMember) ||
    interaction.member.id !== interaction.user.id ||
    interaction.member.guild.id !== interaction.guildId
  ) {
    throw new Error('Media quota admission is unavailable');
  }
  let dispatch = execute;
  const result = await quota.executeReserved({
    operationKey: `discord:${interaction.id}:media`,
    guildId: interaction.guildId,
    userId: interaction.user.id,
    member: interaction.member,
    usageType,
    requestedAmount: amount,
    minimumAmount: amount,
    signal,
    beforeAttempt: async () => {
      signal.throwIfAborted();
      if (prepare) dispatch = await prepare();
      signal.throwIfAborted();
    },
    execute: async () => {
      signal.throwIfAborted();
      const value = await dispatch();
      onResult?.(value);
      return value;
    },
    getActualAmount: () => amount
  });
  signal.throwIfAborted();
  if (!result.allowed) throw new MediaQuotaDeniedError(result.reason);
  return result.value;
}
