import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  GuildMember,
  ChannelType,
  PermissionFlagsBits
} from 'discord.js';
import { isManagedPromptTarget } from './prompt-controls';
import type { Command } from './types';
import { logger } from '@silo/core';
import { voiceSessionManager } from '../voice';
import { VoiceSessionConflictError } from '../voice/session-manager';
import { areGuildSafeguardsEnabled } from '../security/guild-safeguards';
import { AdminAdapter } from '../database/admin-adapter';
import {
  systemPromptManager,
  resolveManagedGuildPersonaPolicy,
  composeSystemPromptWithSafety,
  deploymentDetector,
  resolvePromptPolicy
} from '../security';
import { QuotaMiddleware } from '../middleware/quota';
import type { QuotaReservationRow } from '../database/admin-adapter';
import type { VoiceQuotaJournal } from '../voice/quota-journal';
import type { RealtimeSession } from '../voice/realtime-session';

const MAX_VOICE_SESSION_MINUTES = 10;
const VOICE_PARTICIPATION_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.Speak
];
const BOT_VOICE_UNAVAILABLE =
  'Silo needs View Channel, Connect, and Speak permissions and must be unmuted and undeafened.';
const REQUESTER_VOICE_UNAVAILABLE =
  'Ask a moderator to remove your server mute or deafen before using /speak.';
const REQUESTER_VOICE_MUTED = 'Unmute and undeafen yourself in Discord before using /speak.';
const VOICE_SHUTTING_DOWN = 'Silo is shutting down. Please try again shortly.';
class VoiceParticipationError extends Error {}

export class SpeakCommand implements Command {
  public readonly data = new SlashCommandBuilder()
    .setName('speak')
    .setDescription('Start a voice conversation with Silo in a voice channel')
    .addChannelOption(option =>
      option
        .setName('channel')
        .setDescription('Voice channel to join (defaults to your current channel)')
        .setRequired(false)
        .addChannelTypes(ChannelType.GuildVoice)
    )
    .addStringOption(option =>
      option
        .setName('voice')
        .setDescription('Voice to use for responses')
        .setRequired(false)
        .addChoices(
          { name: 'Alloy (neutral)', value: 'alloy' },
          { name: 'Ash (conversational)', value: 'ash' },
          { name: 'Ballad (warm)', value: 'ballad' },
          { name: 'Coral (friendly)', value: 'coral' },
          { name: 'Echo (clear)', value: 'echo' },
          { name: 'Sage (calm)', value: 'sage' },
          { name: 'Shimmer (soft)', value: 'shimmer' },
          { name: 'Verse (expressive)', value: 'verse' }
        )
    );

  constructor(
    private adminDb: AdminAdapter,
    private quotaMiddleware?: QuotaMiddleware,
    private voiceQuotaJournal?: VoiceQuotaJournal,
    private shutdownSignal?: AbortSignal
  ) {}

  async execute(interaction: ChatInputCommandInteraction) {
    const member = interaction.member as GuildMember;
    if (!interaction.guildId || !member?.voice) {
      await interaction.reply({
        content: 'This command requires a server voice channel.',
        ephemeral: true
      });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    const selectedChannel = interaction.options.getChannel('channel');

    // Determine which voice channel to use
    let voiceChannel;
    if (selectedChannel) {
      // User specified a channel - fetch full channel from guild to get voiceAdapterCreator
      const fetchedChannel = await interaction.guild?.channels
        .fetch(selectedChannel.id)
        .catch(() => null);
      if (!fetchedChannel) {
        await interaction.editReply({ content: 'Could not find the specified channel.' });
        return;
      }
      voiceChannel = fetchedChannel;
    } else {
      // Default to user's current voice channel
      voiceChannel = member.voice.channel;
    }

    // Check if user is in a voice channel (if no channel specified)
    if (!voiceChannel) {
      await interaction.editReply({
        content: 'Join a regular voice channel before using /speak.'
      });
      return;
    }

    // Check if it's a valid voice channel type
    if (voiceChannel.type !== ChannelType.GuildVoice) {
      await interaction.editReply({ content: 'Please select a regular voice channel.' });
      return;
    }

    const hasChannelAccess = () =>
      member.voice.channelId === voiceChannel.id &&
      voiceChannel.permissionsFor(interaction.user)?.has(VOICE_PARTICIPATION_PERMISSIONS);
    const requesterVoiceError = () => {
      if (member.voice.serverMute || member.voice.serverDeaf) return REQUESTER_VOICE_UNAVAILABLE;
      if (member.voice.selfMute || member.voice.selfDeaf) return REQUESTER_VOICE_MUTED;
      return null;
    };
    const botCanParticipate = () => {
      const bot = voiceChannel.guild.members.me;
      return Boolean(
        bot &&
        voiceChannel.permissionsFor(bot)?.has(VOICE_PARTICIPATION_PERMISSIONS) &&
        !bot.voice.serverMute &&
        !bot.voice.serverDeaf &&
        !bot.voice.selfMute &&
        !bot.voice.selfDeaf
      );
    };
    const channelAccessMessage =
      'Join the selected voice channel with View Channel, Connect, and Speak permissions first.';
    const requireChannelAccess = () => {
      if (!hasChannelAccess()) throw new VoiceParticipationError(channelAccessMessage);
    };
    if (!hasChannelAccess()) {
      await interaction.editReply({
        content: channelAccessMessage
      });
      return;
    }
    const requesterUnavailable = requesterVoiceError();
    if (requesterUnavailable) {
      await interaction.editReply({ content: requesterUnavailable });
      return;
    }
    if (!botCanParticipate()) {
      await interaction.editReply({ content: BOT_VOICE_UNAVAILABLE });
      return;
    }
    const requireParticipation = () => {
      if (this.shutdownSignal?.aborted) throw new VoiceParticipationError(VOICE_SHUTTING_DOWN);
      requireChannelAccess();
      const voiceError = requesterVoiceError();
      if (voiceError) throw new VoiceParticipationError(voiceError);
      if (!botCanParticipate()) throw new VoiceParticipationError(BOT_VOICE_UNAVAILABLE);
    };

    const guildId = interaction.guildId!;
    const userId = interaction.user.id;

    // Check if user is already speaking
    if (voiceSessionManager.isUserSpeaking(guildId, userId)) {
      await interaction.editReply({
        content: 'You already have an active voice session. Use `/stopspeaking` to end it first.'
      });
      return;
    }

    const quota = this.quotaMiddleware;
    const journal = this.voiceQuotaJournal;
    if (!quota || !journal) {
      await interaction.editReply({ content: 'Voice quota is unavailable.' });
      return;
    }

    try {
      await journal.assertReady();
    } catch {
      logger.error('Voice quota journal is unavailable');
      await interaction.editReply({ content: 'Voice quota is unavailable.' });
      return;
    }

    let rollbackUnusedConnection: (() => Promise<void>) | undefined;
    let reservation: QuotaReservationRow | undefined;
    let journaledStart = false;
    let attemptTransitionStarted = false;
    let providerStarted = false;
    let session: RealtimeSession;

    try {
      // Get OpenAI API key from environment
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        await interaction.editReply({
          content: 'Voice features are not configured. Please contact the bot administrator.'
        });
        return;
      }

      // Get the voice system prompt for this guild
      const managedPersona = resolveManagedGuildPersonaPolicy(guildId);
      // A managed voice reset restores the persona, never the saved text prompt.
      const stored = managedPersona
        ? await this.adminDb.getSavedSystemPrompt(guildId, true)
        : await this.adminDb.getSystemPrompt(guildId, true);
      const safeguardsEnabled = await areGuildSafeguardsEnabled(guildId);
      const approvedVoice = !safeguardsEnabled && isManagedPromptTarget(guildId, true);
      const customPrompt = managedPersona
        ? approvedVoice && stored.enabled && stored.prompt
          ? systemPromptManager.validatePrompt(stored.prompt, true).sanitizedPrompt
          : null
        : systemPromptManager.getEffectivePrompt(stored.prompt, stored.enabled, true).prompt;
      const managedPrompt = safeguardsEnabled
        ? managedPersona?.prompt
        : managedPersona?.promptWithoutContentSafeguards || managedPersona?.prompt;
      const promptPolicy = resolvePromptPolicy({
        customPrompt,
        defaultPrompt:
          managedPrompt ||
          'You are a helpful AI assistant in a Discord voice channel. Keep responses concise and conversational.',
        allowedPromptHashesRaw: approvedVoice
          ? undefined
          : process.env.SAFETY_ALLOWED_PROMPT_HASHES,
        requireCustomPromptAllowlist: !approvedVoice && deploymentDetector.getConfig().isProduction
      });
      const instructions = composeSystemPromptWithSafety(
        promptPolicy.effectivePrompt,
        safeguardsEnabled
      );

      requireParticipation();
      const admission = await quota.reserveQuota({
        operationKey: `discord:${interaction.id}:speak`,
        guildId,
        userId,
        member,
        usageType: 'voice_minutes',
        requestedAmount: MAX_VOICE_SESSION_MINUTES,
        minimumAmount: 1,
        signal: this.shutdownSignal
      });
      if (!admission.allowed) {
        await interaction.editReply({
          content: this.shutdownSignal?.aborted ? VOICE_SHUTTING_DOWN : admission.reason
        });
        return;
      }
      reservation = admission.reservation;
      const reserved = reservation;
      journal.begin(reserved.idempotencyKey);
      journaledStart = true;
      requireParticipation();

      // Join the voice channel if not already connected
      await voiceSessionManager.joinChannel(voiceChannel, rollback => {
        rollbackUnusedConnection = rollback;
      });
      requireParticipation();

      // Start the realtime session for this user with custom instructions
      const voice = interaction.options.getString('voice') || 'alloy';
      session = await voiceSessionManager.startSpeaking(guildId, userId, apiKey, {
        voice,
        assistantSafetyPolicy: managedPersona?.assistantSafetyPolicy,
        instructions,
        managedVoicePrompt: approvedVoice ? (customPrompt ?? undefined) : undefined,
        maxDurationMs: reserved.reservedAmount * 60_000,
        beforeConnect: async () => {
          requireParticipation();
          attemptTransitionStarted = true;
          await quota.markQuotaAttempted(reserved);
        },
        authorizeConnection: () => {
          requireParticipation();
          // Quota starts at provider dispatch, with a one-minute minimum.
          journal.authorize(reserved.idempotencyKey, reserved.reservedAmount);
          providerStarted = true;
        },
        beforeAttach: requireParticipation,
        onEnd: (durationMs, shuttingDown) => {
          const minutes = Math.max(
            1,
            Math.min(reserved.reservedAmount, Math.ceil(durationMs / 60_000))
          );
          journal.record(reserved.idempotencyKey, minutes, !shuttingDown);
          if (!shuttingDown) void journal.flush();
        }
      });
    } catch (error) {
      const expectedError =
        error instanceof VoiceSessionConflictError || error instanceof VoiceParticipationError;
      if (!expectedError) logger.error('[SpeakCommand] Error:', error);

      if (reservation && !providerStarted) {
        if (journaledStart) journal.cancel(reservation.idempotencyKey);
        if (!attemptTransitionStarted) {
          await quota.releaseUnattemptedQuota(reservation, 'voice_start_cancelled').catch(() => {
            logger.warn('Unattempted voice reservation release is pending');
          });
        }
        if (journaledStart) void journal.flush();
      }

      if (rollbackUnusedConnection) {
        await rollbackUnusedConnection().catch(cleanupError => {
          logger.warn(
            '[SpeakCommand] Failed to roll back an unused voice connection',
            cleanupError
          );
        });
      }

      await interaction.editReply({
        content: expectedError
          ? error.message
          : 'Could not start a voice session in this channel. Try again in a moment.'
      });
      return;
    }

    const success = {
      content: `Voice session started in **${voiceChannel.name}**. Speak naturally and Silo will respond.\n\nUse \`/stopspeaking\` when you're done.`
    };
    const ended = {
      content: 'The voice session ended before you could join. Run `/speak` to try again.'
    };
    const canGreet = () =>
      voiceSessionManager.isReadyForSpeaker(guildId, userId, session) &&
      hasChannelAccess() &&
      !requesterVoiceError() &&
      botCanParticipate();
    const stopUnconfirmed = () =>
      voiceSessionManager.stopSpeaking(guildId, userId, session).catch(error =>
        logger.warn('[SpeakCommand] Could not stop the unconfirmed voice session', {
          errorType: error instanceof Error ? error.name : 'unknown'
        })
      );
    let reply = canGreet() ? success : ended;
    try {
      await interaction.editReply(reply).catch(() => {
        reply = canGreet() ? success : ended;
        return interaction.editReply(reply);
      });
    } catch (error) {
      logger.warn('[SpeakCommand] Voice startup confirmation could not be delivered', {
        errorType: error instanceof Error ? error.name : 'unknown'
      });
      await stopUnconfirmed();
      return;
    }
    if (reply === ended || !canGreet()) {
      await stopUnconfirmed();
      if (reply === success) {
        await interaction
          .editReply(ended)
          .catch(() =>
            logger.warn('[SpeakCommand] Could not update the ended voice session reply')
          );
      }
      return;
    }
    session.sendGreeting();
  }
}
