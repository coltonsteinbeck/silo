import { resolveManagedGuildPersonaPolicy } from '../security/guild-persona-policy';
import { sanitizeDiscordMassMentions } from '../security/output-sanitizer';
import {
  promptModalId,
  promptLock,
  promptStatus,
  usesManagedPromptApproval
} from './prompt-controls';
import { performance } from 'node:perf_hooks';
import {
  ButtonInteraction,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  GuildMember,
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder
} from 'discord.js';
import { Command } from './types';
import { AdminAdapter } from '../database/admin-adapter';
import { PermissionManager } from '../permissions/manager';
import { logger } from '@silo/core';

// Maximum system prompt length (characters)
const MAX_SYSTEM_PROMPT_LENGTH = 4000;
const PROMPT_MODAL_PREFILL_TIMEOUT_MS = 1200;
const PROMPT_MODAL_PREPARATION_MS = 2500;

async function withinPromptBudget<T>(
  work: () => Promise<T>,
  remainingMs: number,
  fallback: T
): Promise<T> {
  if (remainingMs <= 0) return fallback;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<T>(resolve => {
        timeout = setTimeout(() => resolve(fallback), remainingMs);
      })
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

export class ConfigCommand implements Command {
  public readonly data;

  constructor(
    private adminDb: AdminAdapter,
    private permissions: PermissionManager
  ) {
    this.data = new SlashCommandBuilder()
      .setName('config')
      .setDescription('Configure server settings')
      .setDMPermission(false)
      .addSubcommand(sub =>
        sub
          .setName('auto-thread')
          .setDescription('Enable or disable automatic thread creation')
          .addBooleanOption(opt =>
            opt.setName('enabled').setDescription('Enable automatic threads').setRequired(true)
          )
      )
      .addSubcommand(sub =>
        sub
          .setName('retention')
          .setDescription('Set memory retention period in days')
          .addIntegerOption(opt =>
            opt
              .setName('days')
              .setDescription('Number of days to retain memories (1-365)')
              .setRequired(true)
              .setMinValue(1)
              .setMaxValue(365)
          )
      )
      .addSubcommand(sub =>
        sub
          .setName('rate-limit')
          .setDescription('Set rate limit multiplier')
          .addNumberOption(opt =>
            opt
              .setName('multiplier')
              .setDescription('Multiplier for rate limits (0.1-10.0)')
              .setRequired(true)
              .setMinValue(0.1)
              .setMaxValue(10.0)
          )
      )
      .addSubcommand(sub =>
        sub
          .setName('alerts-channel')
          .setDescription('Set the channel for system alerts and notifications')
          .addChannelOption(opt =>
            opt
              .setName('channel')
              .setDescription('Channel for alerts (leave empty to use system channel)')
              .addChannelTypes(ChannelType.GuildText)
          )
      )
      .addSubcommand(sub =>
        sub
          .setName('system-prompt')
          .setDescription('Set a custom system prompt for AI responses')
          .addStringOption(opt =>
            opt
              .setName('action')
              .setDescription('What to do with the system prompt')
              .setRequired(true)
              .addChoices(
                { name: 'Set/Edit', value: 'edit' },
                { name: 'View', value: 'view' },
                { name: 'Enable', value: 'enable' },
                { name: 'Disable', value: 'disable' },
                { name: 'Clear', value: 'clear' }
              )
          )
          .addStringOption(opt =>
            opt
              .setName('type')
              .setDescription('Prompt type (default: text)')
              .addChoices(
                { name: 'Text Chat', value: 'text' },
                { name: 'Voice Chat', value: 'voice' }
              )
          )
      )
      .addSubcommand(sub =>
        sub.setName('view').setDescription('View current server configuration')
      ) as any;
  }

  async openPromptEditor(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    forVoice: boolean
  ) {
    const guildId = interaction.guildId;
    const requesterId = interaction.user.id;
    const deny = (content: string) => interaction.reply({ content, ephemeral: true });
    if (
      !guildId ||
      !interaction.guild ||
      ('customId' in interaction &&
        interaction.customId !==
          `prompt_edit:${forVoice ? 'voice' : 'text'}:${guildId}:${requesterId}`)
    ) {
      await deny('Open your own server settings with /config view.');
      return;
    }
    const guild = interaction.guild;
    const typeLabel = forVoice ? 'voice' : 'text';
    const interactionAgeMs = Number.isFinite(interaction.createdTimestamp)
      ? Math.max(0, Date.now() - interaction.createdTimestamp)
      : 0;
    // Leave time to send the modal or denial before Discord's first-response deadline.
    const modalDeadline = performance.now() + PROMPT_MODAL_PREPARATION_MS - interactionAgeMs;
    const modalRemaining = () => modalDeadline - performance.now();

    const member = await withinPromptBudget(
      () => guild.members.fetch({ user: requesterId, force: true }).catch(() => null),
      modalRemaining(),
      null
    );
    if (!(member instanceof GuildMember)) {
      await deny('Could not verify permissions.');
      return;
    }
    const admin = await withinPromptBudget(
      () => this.permissions.isAdmin(guildId, requesterId, member).catch(() => null),
      modalRemaining(),
      null
    );
    if (admin === null) {
      await deny('Could not verify permissions.');
      return;
    }
    if (!admin) {
      await deny('You need admin permissions to use this command.');
      return;
    }
    const canChangePrompt = () =>
      guild.members.cache.get(requesterId)?.permissions.has(PermissionFlagsBits.Administrator);
    const denyPromptAccess = () =>
      deny('You need Discord Administrator permission to edit the system prompt.');
    if (!canChangePrompt()) {
      await denyPromptAccess();
      return;
    }
    const lock = await withinPromptBudget(
      () => promptLock(guildId, forVoice),
      modalRemaining(),
      'Could not verify prompt policy. Please try again.'
    );
    if (lock) {
      await deny(lock);
      return;
    }
    const loadPrompt = () =>
      this.adminDb
        .getSavedSystemPrompt(guildId, forVoice)
        .then(result => result.prompt)
        .catch(() => null);
    const prompt = await withinPromptBudget(
      loadPrompt,
      Math.min(PROMPT_MODAL_PREFILL_TIMEOUT_MS, modalRemaining()),
      null
    );
    if (!canChangePrompt()) {
      await denyPromptAccess();
      return;
    }

    const modal = new ModalBuilder()
      .setCustomId(promptModalId(guildId, requesterId, forVoice))
      .setTitle(`Edit ${typeLabel.charAt(0).toUpperCase() + typeLabel.slice(1)} System Prompt`);

    const promptInput = new TextInputBuilder()
      .setCustomId('prompt_input')
      .setLabel(`System Prompt (max ${MAX_SYSTEM_PROMPT_LENGTH} chars)`)
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('You are a helpful AI assistant...')
      .setMaxLength(MAX_SYSTEM_PROMPT_LENGTH)
      .setRequired(false);

    // Pre-fill with existing prompt if there is one
    if (prompt) {
      promptInput.setValue(prompt.slice(0, MAX_SYSTEM_PROMPT_LENGTH));
    }

    const row = new ActionRowBuilder<TextInputBuilder>().addComponents(promptInput);
    modal.addComponents(row);

    await interaction.showModal(modal);
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guildId || !interaction.member) {
      await interaction.reply({
        content: 'This command can only be used in a server.',
        ephemeral: true
      });
      return;
    }

    const subcommand = interaction.options.getSubcommand();
    const promptAction =
      subcommand === 'system-prompt' ? interaction.options.getString('action', true) : null;
    const editingPrompt = promptAction === 'edit';
    if (editingPrompt)
      return this.openPromptEditor(interaction, interaction.options.getString('type') === 'voice');
    const deferred = subcommand === 'view' || Boolean(promptAction);
    if (deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const respond = (content: string) =>
      deferred
        ? interaction.editReply({ content })
        : interaction.reply({ content, ephemeral: true });

    const guild = interaction.guild;
    const guildId = interaction.guildId;
    const requesterId = interaction.user.id;
    const fetchPromptMember = async () =>
      (await guild?.members.fetch({ user: requesterId, force: true }).catch(() => null)) ?? null;
    const member = promptAction ? await fetchPromptMember() : interaction.member;
    if (!(member instanceof GuildMember)) {
      await respond('Could not verify permissions.');
      return;
    }

    const isAdmin = await this.permissions.isAdmin(guildId, requesterId, member);
    if (!isAdmin) {
      await respond('You need admin permissions to use this command.');
      return;
    }

    try {
      switch (subcommand) {
        case 'provider': {
          await interaction.reply({
            content: 'Answer routing is automatic. This setting is no longer available.',
            ephemeral: true
          });
          break;
        }

        case 'auto-thread': {
          const enabled = interaction.options.getBoolean('enabled', true);
          await this.adminDb.setServerConfig({
            guildId: interaction.guildId,
            autoThread: enabled
          });

          await this.adminDb.logAction({
            guildId: interaction.guildId,
            userId: interaction.user.id,
            action: 'config_changed',
            details: { setting: 'auto-thread', value: enabled }
          });

          await interaction.reply({
            content: `✅ Automatic threads ${enabled ? 'enabled' : 'disabled'}`,
            ephemeral: true
          });
          break;
        }

        case 'retention': {
          const days = interaction.options.getInteger('days', true);
          await this.adminDb.setServerConfig({
            guildId: interaction.guildId,
            memoryRetentionDays: days
          });

          await this.adminDb.logAction({
            guildId: interaction.guildId,
            userId: interaction.user.id,
            action: 'config_changed',
            details: { setting: 'retention', value: days }
          });

          await interaction.reply({
            content: `✅ Memory retention set to **${days}** days`,
            ephemeral: true
          });
          break;
        }

        case 'rate-limit': {
          const multiplier = interaction.options.getNumber('multiplier', true);
          await this.adminDb.setServerConfig({
            guildId: interaction.guildId,
            rateLimitMultiplier: multiplier
          });

          await this.adminDb.logAction({
            guildId: interaction.guildId,
            userId: interaction.user.id,
            action: 'config_changed',
            details: { setting: 'rate-limit', value: multiplier }
          });

          await interaction.reply({
            content: `✅ Rate limit multiplier set to **${multiplier}x**`,
            ephemeral: true
          });
          break;
        }

        case 'alerts-channel': {
          const channel = interaction.options.getChannel('channel');
          const channelId = channel?.id ?? interaction.guild?.systemChannelId ?? null;

          // Update the warning_channel_id in guild_registry
          await this.adminDb.setAlertsChannel(interaction.guildId, channelId);

          await this.adminDb.logAction({
            guildId: interaction.guildId,
            userId: interaction.user.id,
            action: 'config_changed',
            details: { setting: 'alerts-channel', value: channelId }
          });

          const channelMention = channelId ? `<#${channelId}>` : 'system channel';
          await interaction.reply({
            content: `✅ Alerts channel set to ${channelMention}`,
            ephemeral: true
          });
          break;
        }

        case 'system-prompt': {
          const action = promptAction;
          const promptType = interaction.options.getString('type') || 'text';
          const forVoice = promptType === 'voice';
          const typeLabel = forVoice ? 'voice' : 'text';

          const currentMember = () => guild?.members.cache.get(requesterId);
          const denyPromptAccess = () =>
            respond(
              action === 'view'
                ? 'Could not verify permissions.'
                : `You need Discord Administrator permission to ${action} the system prompt.`
            );
          const canChangePrompt = (requester: GuildMember | null | undefined) =>
            requester?.permissions.has(PermissionFlagsBits.Administrator);
          const requester = action === 'view' ? currentMember() : await fetchPromptMember();
          if (!requester || (action !== 'view' && !canChangePrompt(requester))) {
            await denyPromptAccess();
            return;
          }

          const lock = await promptLock(guildId, forVoice);
          if (lock) {
            await respond(lock);
            return;
          }
          // The policy lookup can outlive the requester's guild membership or role.
          if (action !== 'view' && !canChangePrompt(currentMember())) {
            await denyPromptAccess();
            return;
          }
          switch (action) {
            case 'view': {
              const { prompt, enabled } = await this.adminDb.getSavedSystemPrompt(
                guildId,
                forVoice
              );
              if (!currentMember()) {
                await denyPromptAccess();
                return;
              }

              if (!prompt) {
                await respond(
                  `📝 No custom ${typeLabel} system prompt is set.${forVoice && !resolveManagedGuildPersonaPolicy(guildId) ? ' Voice falls back to the text prompt when eligible.' : ''}\n\nUse \`/config system-prompt action:Set/Edit\` to add one.`
                );
                return;
              }

              const status = promptStatus(
                prompt,
                enabled,
                await usesManagedPromptApproval(guildId, forVoice)
              );
              const truncatedPrompt =
                prompt.length > 1500 ? prompt.substring(0, 1500) + '...\n*(truncated)*' : prompt;

              await interaction.editReply({
                allowedMentions: { parse: [] },
                content: `**${typeLabel.charAt(0).toUpperCase() + typeLabel.slice(1)} System Prompt** (${status})\n\`\`\`\n${sanitizeDiscordMassMentions(truncatedPrompt)}\n\`\`\`\n*Length: ${prompt.length} characters*`
              });
              break;
            }

            case 'enable': {
              await this.adminDb.toggleSystemPrompt(interaction.guildId, true, {
                actorUserId: interaction.user.id,
                promptType: forVoice ? 'voice' : 'text'
              });
              await respond(
                'Custom prompts enabled. Runtime policy still applies. Use /config system-prompt view to check the saved prompt.'
              );
              break;
            }

            case 'disable': {
              await this.adminDb.toggleSystemPrompt(interaction.guildId, false, {
                actorUserId: interaction.user.id,
                promptType: forVoice ? 'voice' : 'text'
              });
              await respond(
                '⏸️ Custom text and voice system prompts **disabled** (prompts preserved)'
              );
              break;
            }

            case 'clear': {
              await this.adminDb.setSystemPrompt(interaction.guildId, null, {
                forVoice,
                actorUserId: interaction.user.id
              });
              await respond(
                `🗑️ ${typeLabel.charAt(0).toUpperCase() + typeLabel.slice(1)} system prompt **cleared**`
              );
              break;
            }
          }
          break;
        }

        case 'view': {
          const config = await this.adminDb.getServerConfig(interaction.guildId);
          const alertsChannelId = await this.adminDb.getAlertsChannel(interaction.guildId);
          const alertsChannel = alertsChannelId ? `<#${alertsChannelId}>` : 'Not set';
          const buttons = new ActionRowBuilder<ButtonBuilder>();
          const describePrompt = async (voice: boolean) => {
            if (await promptLock(guildId, voice)) return 'Managed by server policy';
            const kind = voice ? 'voice' : 'text';
            if (member.permissions.has(PermissionFlagsBits.Administrator)) {
              buttons.addComponents(
                new ButtonBuilder()
                  .setStyle(ButtonStyle.Secondary)
                  .setLabel(`Edit ${kind} prompt`)
                  .setCustomId(`prompt_edit:${kind}:${guildId}:${requesterId}`)
              );
            }
            const { prompt, enabled } = await this.adminDb.getSavedSystemPrompt(guildId, voice);
            return prompt
              ? promptStatus(prompt, enabled, await usesManagedPromptApproval(guildId, voice))
              : voice && !resolveManagedGuildPersonaPolicy(guildId)
                ? 'No override · text fallback when eligible'
                : 'No override · default policy';
          };
          const textPromptStatus = await describePrompt(false);
          const voicePromptStatus = await describePrompt(true);

          const lines = [
            '**Current Server Configuration:**',
            `• Auto Thread: ${config?.autoThread ? 'Enabled' : 'Disabled'}`,
            `• Memory Retention: ${config?.memoryRetentionDays || 30} days`,
            `• Rate Limit Multiplier: ${config?.rateLimitMultiplier || 1.0}x`,
            `• Alerts Channel: ${alertsChannel}`,
            `• Text System Prompt: ${textPromptStatus}`,
            `• Voice System Prompt: ${voicePromptStatus}`
          ];

          await interaction.editReply({
            content: lines.join('\n'),
            components: buttons.components.length ? [buttons] : []
          });
          break;
        }

        default:
          await interaction.reply({
            content: 'Unknown subcommand.',
            ephemeral: true
          });
      }
    } catch (error) {
      logger.error('Error in config command:', error);
      await respond('An error occurred while updating configuration.');
    }
  }
}
