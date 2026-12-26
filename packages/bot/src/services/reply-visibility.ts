import { URLSearchParams } from 'node:url';
import type { ConversationMessage } from '@silo/core';
import { HTTPError, Routes, type GuildTextBasedChannel } from 'discord.js';

type Source = Pick<ConversationMessage, 'guildId' | 'channelId' | 'discordMessageId'>;

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[1-9]\d{14,19}$/.test(id) && BigInt(id) < 2n ** 64n;
}

export async function replySourcesVisible(
  channel: GuildTextBasedChannel,
  guildId: string,
  channelId: string,
  rows: readonly Source[]
): Promise<boolean> {
  if (
    !validId(guildId) ||
    !validId(channelId) ||
    channel.id !== channelId ||
    channel.guildId !== guildId
  )
    return false;

  const targets = new Set<string>();
  for (const row of rows) {
    const id = row.discordMessageId;
    if (row.guildId !== guildId || row.channelId !== channelId || !validId(id) || targets.has(id))
      return false;
    targets.add(id);
  }
  if (!targets.size) return false;
  const missing = new Set(targets);

  // For a single turn, avoid retrieving neighbours. Longer chains share one
  // fresh check. Raw REST avoids populating SDK caches with unrelated messages.
  if (rows.length >= 4) {
    const limit = Math.min(19, 2 * rows.length - 1);
    const query = new URLSearchParams({
      around: rows[Math.floor(rows.length / 2)]!.discordMessageId!,
      limit: String(limit)
    });
    try {
      const batch = await channel.client.rest.get(Routes.channelMessages(channelId), { query });
      // Discord can return an empty list when history permission is missing.
      if (!Array.isArray(batch) || !batch.length || batch.length > limit) return false;
      for (const item of batch) {
        if (!validId(item?.id)) return false;
        if (!targets.has(item.id)) continue;
        if (
          !missing.delete(item.id) ||
          item.channel_id !== channelId ||
          ('guild_id' in item && item.guild_id !== guildId) ||
          item.edited_timestamp !== null
        )
          return false;
      }
    } catch (error) {
      // Retry transient server failures via individual reads. Never retry a denial.
      if (!(error instanceof HTTPError) || error.status < 500) return false;
    }
  }

  const checks = Array.from(missing, async message => {
    try {
      const source = await channel.messages.fetch({ message, force: true, cache: false });
      return (
        source.id === message &&
        source.channelId === channelId &&
        source.guildId === guildId &&
        source.editedTimestamp === null
      );
    } catch {
      return false;
    }
  });
  return (await Promise.all(checks)).every(Boolean);
}
