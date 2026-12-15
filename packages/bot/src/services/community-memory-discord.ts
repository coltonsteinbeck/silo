import {
  ApplicationCommandType,
  ChannelType,
  ContextMenuCommandBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SnowflakeUtil,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Guild,
  type Message,
  type MessageContextMenuCommandInteraction,
  type MessageMentionOptions,
  type PartialMessage,
  type TextChannel
} from 'discord.js';
import { logger } from '@silo/core';
import type { CommunityMemoryStore } from '../database/community-memory';
import { classifyAssistantOutputSafetyDeterministic } from '../security/prompt-safety';

export const communityMemoryCommand = new SlashCommandBuilder()
  .setName('community-memory')
  .setDescription('Manage or search community memory in this server.')
  .setContexts(InteractionContextType.Guild)
  .addSubcommand(command =>
    command
      .setName('consent')
      .setDescription('Opt out of community memory or re-enable it for future messages.')
      .addBooleanOption(option =>
        option
          .setName('enabled')
          .setDescription('Use false to opt out and remove your saved messages.')
          .setRequired(true)
      )
  )
  .addSubcommand(command =>
    command
      .setName('channel')
      .setDescription(
        'Enable memory in a public channel where Silo can send the notice, or clear the channel.'
      )
      .addChannelOption(option =>
        option
          .setName('channel')
          .setDescription('Text channel.')
          .addChannelTypes(ChannelType.GuildText)
          .setRequired(true)
      )
      .addBooleanOption(option =>
        option
          .setName('enabled')
          .setDescription(
            'Enable saves and automatic capture by default, or disable and clear this channel.'
          )
          .setRequired(true)
      )
      .addBooleanOption(option =>
        option
          .setName('automatic')
          .setDescription('Capture eligible future messages automatically (defaults to true).')
      )
  )
  .addSubcommand(command =>
    command
      .setName('enroll-all')
      .setDescription(
        'Manage Server: enroll all eligible public text channels in this server in automatic memory.'
      )
  )
  .addSubcommand(command =>
    command
      .setName('search')
      .setDescription('Privately find saved sources in the current channel.')
      .addStringOption(option =>
        option
          .setName('query')
          .setDescription('Words to search for.')
          .setMaxLength(200)
          .setRequired(true)
      )
  );

export const saveCommunitySourceCommand = new ContextMenuCommandBuilder()
  .setName('Save to community memory')
  .setType(ApplicationCommandType.Message)
  .setContexts(InteractionContextType.Guild);

const HISTORY_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ReadMessageHistory
];
const NO_MENTIONS: MessageMentionOptions = { parse: [] };

const enrollingGuilds = new Set<string>();

async function accessibleChannel(
  guild: Guild,
  channelId: string,
  requesterId: string,
  requireNotice = false
): Promise<TextChannel | undefined> {
  const [channel, roles, member, bot] = await Promise.all([
    guild.channels.fetch(channelId, { force: true }),
    guild.roles.fetch(),
    guild.members.fetch({ user: requesterId, force: true }),
    guild.members.fetchMe({ force: true })
  ]);
  const everyone = roles.get(guild.id);
  if (
    channel?.type !== ChannelType.GuildText ||
    channel.nsfw ||
    !everyone ||
    (requireNotice && !member.permissions.has(PermissionFlagsBits.ManageGuild)) ||
    !channel.permissionsFor(everyone).has(HISTORY_PERMISSIONS) ||
    !channel.permissionsFor(member).has(HISTORY_PERMISSIONS) ||
    !channel
      .permissionsFor(bot)
      .has(
        requireNotice
          ? [...HISTORY_PERMISSIONS, PermissionFlagsBits.SendMessages]
          : HISTORY_PERMISSIONS
      )
  ) {
    return;
  }
  return channel;
}

function eligibleText(message: Message<true>): boolean {
  if (
    message.author.bot ||
    message.webhookId ||
    message.attachments.size ||
    message.stickers.size ||
    !message.content.trim()
  )
    return false;
  return classifyAssistantOutputSafetyDeterministic(message.content).allowed;
}

function sourceKey(message: Message<true> | PartialMessage<true>) {
  return {
    guildId: message.guildId,
    channelId: message.channelId,
    messageId: message.id,
    createdAt: new Date(SnowflakeUtil.timestampFrom(message.id))
  };
}

// Discord dispatches updates while the initial capture can still be waiting on I/O.
export class CommunityCaptureQueue {
  private readonly pending = new Map<string, Promise<void>>();

  // At most 32 new 2,000-character messages in flight. Edits still invalidate stored revisions.
  canStart(messageId: string) {
    return this.pending.size < 32 && !this.pending.has(messageId);
  }

  run(messageId: string, capture: () => Promise<void>) {
    const prior = this.pending.get(messageId);
    const next = (prior ?? Promise.resolve()).then(capture, capture);
    this.pending.set(messageId, next);
    return next.finally(() => {
      if (this.pending.get(messageId) === next) this.pending.delete(messageId);
    });
  }
}

export async function captureCommunityMessage(
  store: CommunityMemoryStore,
  message: Message | PartialMessage,
  editing: boolean,
  accepting: () => boolean,
  admit?: (guildId: string, authorId: string) => boolean
) {
  if (!message.inGuild() || message.author?.bot || !accepting()) return;
  if (message.partial && !(await store.channelEnabled(message.guildId, message.channelId))) return;
  const complete = message.partial ? await message.fetch() : message;
  const key = sourceKey(complete);
  const mode = await store.captureMode(key, complete.author.id, editing);
  if (!mode || (admit && !admit(key.guildId, complete.author.id))) return;
  const channel = await accessibleChannel(complete.guild, complete.channelId, complete.author.id);
  const fresh = await channel?.messages.fetch({ message: complete.id, force: true, cache: false });
  if (!accepting()) return;
  if (!fresh || !eligibleText(fresh) || communityRecallQuery(fresh.content, fresh.client.user.id)) {
    if (editing) {
      const revision = fresh ?? complete;
      await store.clearRevision(key, revision.editedAt ?? revision.createdAt);
    }
    return;
  }
  if (accepting())
    await store.capture(
      {
        ...key,
        authorId: fresh.author.id,
        body: fresh.content,
        revision: fresh.editedAt ?? fresh.createdAt
      },
      mode
    );
}

export function communityRecallQuery(
  content: string,
  applicationUserId: string
): string | undefined {
  if (!/^\d{15,22}$/.test(applicationUserId)) return;
  return (
    new RegExp(`^\\s*<@!?${applicationUserId}>\\s+recall:\\s+([^\\n]{1,200})$`, 'i')
      .exec(content)?.[1]
      ?.trim() || undefined
  );
}

export async function findCommunitySourceLinks(
  store: Pick<CommunityMemoryStore, 'searchSourceIds'>,
  guild: Guild,
  channelId: string,
  requesterId: string,
  query: string
): Promise<string[]> {
  const channel = await accessibleChannel(guild, channelId, requesterId);
  if (!channel) return [];
  const candidates = await store.searchSourceIds(guild.id, channelId, query);
  const messages = await Promise.all(
    candidates.map(async candidate => {
      const message = await channel.messages
        .fetch({ message: candidate.message_id, force: true, cache: false })
        .catch(() => undefined);
      const timestamp = message?.editedTimestamp ?? message?.createdTimestamp;
      if (
        message?.guildId === guild.id &&
        message.channelId === channelId &&
        timestamp === candidate.source_revision.getTime() &&
        eligibleText(message)
      )
        return message;
    })
  );
  const current = new Map(
    (await store.searchSourceIds(guild.id, channelId, query)).map(source => [
      source.message_id,
      source.source_revision.getTime()
    ])
  );
  if (!(await accessibleChannel(guild, channelId, requesterId))) return [];
  return messages.flatMap(message =>
    message && current.get(message.id) === (message.editedTimestamp ?? message.createdTimestamp)
      ? [message.url]
      : []
  );
}

function sendEnrollmentNotice(channel: TextChannel, automatic: boolean) {
  return channel.send({
    content:
      (automatic
        ? 'Community memory will automatically save eligible messages here.'
        : 'Members can manually save eligible messages here.') +
      ' Saved messages expire after 30 days. Use /community-memory consent enabled:false to opt out and remove your saved messages.',
    allowedMentions: NO_MENTIONS
  });
}

export async function handleCommunityMemoryCommand(
  interaction: ChatInputCommandInteraction | MessageContextMenuCommandInteraction,
  store: CommunityMemoryStore,
  accepting: () => boolean
): Promise<void> {
  if (!interaction.inCachedGuild() || !accepting()) return;
  const guild = interaction.guild;
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  } catch {
    return;
  }
  const reply = async (content: string) => {
    if (accepting()) await interaction.editReply({ content, allowedMentions: NO_MENTIONS });
  };
  try {
    if (interaction.isMessageContextMenuCommand()) {
      const channel = await accessibleChannel(guild, interaction.channelId, interaction.user.id);
      const message = await channel?.messages.fetch({
        message: interaction.targetId,
        force: true,
        cache: false
      });
      if (!message || !accepting() || !eligibleText(message)) {
        await reply('This message is not eligible for community memory.');
        return;
      }
      const saved =
        accepting() &&
        (await store.capture(
          {
            guildId: guild.id,
            channelId: interaction.channelId,
            messageId: message.id,
            authorId: message.author.id,
            createdAt: message.createdAt,
            revision: message.editedAt ?? message.createdAt,
            body: message.content
          },
          'manual'
        ));
      await reply(
        saved
          ? 'Saved this message to community memory.'
          : 'This source was already saved or is ineligible.'
      );
      return;
    }

    const action = interaction.options.getSubcommand();
    if (action === 'consent') {
      const enabled = interaction.options.getBoolean('enabled', true);
      if (!accepting()) return;
      await store.setConsent(guild.id, interaction.user.id, enabled);
      await reply(
        enabled
          ? 'Future eligible messages may be saved for up to 30 days.'
          : 'Community memory is off for you in this server. Your saved messages were removed.'
      );
      return;
    }
    if (action === 'channel' || action === 'enroll-all') {
      const [member] = await Promise.all([
        guild.members.fetch({ user: interaction.user.id, force: true }),
        guild.roles.fetch()
      ]);
      if (!member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        await reply('You need Manage Server permission to change community memory channels.');
        return;
      }
      if (action === 'enroll-all') {
        if (enrollingGuilds.has(guild.id)) {
          await reply('Enrollment is already running in this server.');
          return;
        }
        enrollingGuilds.add(guild.id);
        let enrolled = 0;
        let existing = 0;
        let failed = 0;
        let paused = false;
        try {
          const channels = await guild.channels.fetch();
          for (const candidate of channels.values()) {
            if (!accepting()) return;
            // Leave time to deliver the summary before the interaction token expires.
            if (Date.now() - interaction.createdTimestamp >= 13 * 60_000) {
              paused = true;
              break;
            }
            if (candidate?.type !== ChannelType.GuildText || candidate.nsfw) continue;
            try {
              if (await store.channelEnabled(guild.id, candidate.id)) {
                existing++;
                continue;
              }
              const channel = await accessibleChannel(
                guild,
                candidate.id,
                interaction.user.id,
                true
              );
              if (!channel || !accepting()) continue;
              await sendEnrollmentNotice(channel, true);
              if (!accepting()) return;
              if (await store.setChannel(guild.id, channel.id, 'automatic', true)) enrolled++;
              else existing++;
            } catch (error) {
              logger.warn('Community memory channel enrollment failed', {
                errorType: error instanceof Error ? error.name : 'unknown'
              });
              failed++;
            }
          }
          await reply(
            `Enrolled ${enrolled} channels. Already enrolled: ${existing}. Failed: ${failed}.` +
              (paused || failed ? ' Run the command again to finish enrollment.' : '')
          );
        } finally {
          enrollingGuilds.delete(guild.id);
        }
        return;
      }
      const selected = interaction.options.getChannel('channel', true);
      const enabled = interaction.options.getBoolean('enabled', true);
      const automatic = interaction.options.getBoolean('automatic') !== false;
      if (enabled) {
        const channel = await accessibleChannel(guild, selected.id, interaction.user.id, true);
        if (!channel) {
          await reply(
            'Choose a public, non-age-restricted text channel with message history access. Silo needs Send Messages to post the member notice.'
          );
          return;
        }
        if (!accepting()) return;
        await sendEnrollmentNotice(channel, automatic);
      }
      if (!accepting()) return;
      await store.setChannel(
        guild.id,
        selected.id,
        enabled ? (automatic ? 'automatic' : 'manual') : 'off'
      );
      await reply(
        enabled
          ? automatic
            ? 'Automatic capture and manual saves are enabled. Members can opt out with /community-memory consent enabled:false.'
            : 'Manual community saves are enabled for this channel.'
          : 'Community memory was cleared and disabled for this channel.'
      );
      return;
    }

    const links = await findCommunitySourceLinks(
      store,
      guild,
      interaction.channelId,
      interaction.user.id,
      interaction.options.getString('query', true)
    );
    await reply(
      links.length
        ? links.map(link => `<${link}>`).join('\n')
        : 'No accessible community sources matched.'
    );
  } catch (error) {
    logger.warn('Community memory request failed', {
      errorType: error instanceof Error ? error.name : 'unknown'
    });
    await reply('Community memory is temporarily unavailable. Please try again later.').catch(
      () => {}
    );
  }
}
