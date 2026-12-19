import {
  unavailable as classifierUnavailable,
  denied as classifierDenied
} from '../services/local-media-safety';
import { createTimedAbortSignal } from '../runtime/abort-signals';
import {
  ActionRowBuilder,
  DiscordAPIError,
  RESTJSONErrorCodes,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  ModalBuilder,
  ModalSubmitInteraction,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle
} from 'discord.js';
import {
  defaultModels,
  legacyOpenAIImageModels,
  logger,
  reportedModelIds,
  resolveActiveOpenAIImageModel
} from '@silo/core';
import { Command } from './types';
import { executeCommandMedia, MediaQuotaDeniedError } from './media-execution';
import {
  ImageModelRejectedBeforeGenerationError,
  ImageModerationDeniedError,
  imageModerationUnavailable
} from '../providers/image-rejection';
import { ProviderRegistry } from '../providers/registry';
import { ImageQuotaSettlementPendingError, QuotaMiddleware } from '../middleware/quota';
import { AdminAdapter } from '../database/admin-adapter';
import { screenExternalUrl, type UrlPolicyOptions } from '../services/url-context';
import {
  moderateCommandPrompt,
  type PromptModerationGuard
} from '../security/command-prompt-moderation';
import { buildMediaReplyPayload } from '../services/media-delivery';
import { summarizeTextForTrace, withLangfuseGeneration } from '../telemetry/langfuse-client';
import { buildLangfuseTags, buildLangfuseTraceMetadata } from '../telemetry/langfuse-metadata';

const DRAW_MODEL_CONFIG = {
  [defaultModels.openai.image]: {
    provider: 'openai',
    maxReferences: 2,
    supportsQuality: true,
    supportsSize: true,
    supportsAspectRatio: false,
    supportsResolution: false
  },
  [defaultModels.xai.image]: {
    provider: 'xai',
    maxReferences: 2,
    supportsQuality: false,
    supportsSize: false,
    supportsAspectRatio: true,
    supportsResolution: true
  }
} as const satisfies Record<
  typeof defaultModels.openai.image | typeof defaultModels.xai.image,
  {
    provider: 'openai' | 'xai';
    maxReferences: number;
    supportsQuality: boolean;
    supportsSize: boolean;
    supportsAspectRatio: boolean;
    supportsResolution: boolean;
  }
>;

type DrawModelName = keyof typeof DRAW_MODEL_CONFIG;

interface DrawSession {
  id: string;
  userId: string;
  channelId: string;
  messageId: string;
  createdAt: number;
  prompt: string;
  model: DrawModelName;
  size: string;
  quality: string;
  aspectRatio: string;
  resolution: string;
  references: string[];
}

interface DrawGeneration {
  content?: string;
  files: AttachmentBuilder[];
  uploaded: boolean;
  failureReason?: string;
}

interface DrawUrlSecurityOptions {
  policy?: UrlPolicyOptions;
  adminDb?: AdminAdapter;
}

interface DrawTraceContext {
  guildId?: string | null;
  channelId?: string | null;
  interactionId?: string | null;
  messageType: 'slash-command' | 'button-interaction';
  commandName: string;
}

const DRAW_SESSION_TTL_MS = 30 * 60 * 1000;

export class DrawCommand implements Command {
  private sessions = new Map<string, DrawSession>();

  data = new SlashCommandBuilder()
    .setName('draw')
    .setDescription('Generate or edit images with multiple image models')
    .addStringOption(option =>
      option.setName('prompt').setDescription('Image description').setRequired(true)
    )
    .addStringOption(option =>
      option
        .setName('model')
        .setDescription('Image model')
        .setRequired(false)
        .addChoices(
          { name: 'OpenAI GPT Image 2.5 Flare', value: defaultModels.openai.image },
          { name: 'xAI Grok Imagine Image', value: defaultModels.xai.image }
        )
    )
    .addStringOption(option =>
      option
        .setName('size')
        .setDescription('OpenAI image dimensions')
        .setRequired(false)
        .addChoices(
          { name: '1024x1024 (Square)', value: '1024x1024' },
          { name: '1536x1024 (Landscape)', value: '1536x1024' },
          { name: '1024x1536 (Portrait)', value: '1024x1536' }
        )
    )
    .addStringOption(option =>
      option
        .setName('quality')
        .setDescription('OpenAI render quality')
        .setRequired(false)
        .addChoices(
          { name: 'Auto', value: 'auto' },
          { name: 'High', value: 'high' },
          { name: 'Medium', value: 'medium' },
          { name: 'Low', value: 'low' }
        )
    )
    .addStringOption(option =>
      option
        .setName('aspect-ratio')
        .setDescription('Aspect ratio (xAI)')
        .setRequired(false)
        .addChoices(
          { name: '1:1', value: '1:1' },
          { name: '16:9', value: '16:9' },
          { name: '9:16', value: '9:16' },
          { name: '3:2', value: '3:2' },
          { name: '2:3', value: '2:3' },
          { name: '4:3', value: '4:3' },
          { name: '3:4', value: '3:4' }
        )
    )
    .addStringOption(option =>
      option
        .setName('resolution')
        .setDescription('Resolution (xAI)')
        .setRequired(false)
        .addChoices({ name: '1K', value: '1k' }, { name: '2K', value: '2k' })
    )
    .addAttachmentOption(option =>
      option.setName('reference1').setDescription('Reference image 1').setRequired(false)
    )
    .addAttachmentOption(option =>
      option.setName('reference2').setDescription('Reference image 2').setRequired(false)
    )
    .addAttachmentOption(option =>
      option.setName('reference3').setDescription('Reference image 3').setRequired(false)
    );

  constructor(
    private registry: ProviderRegistry,
    private quotaMiddleware?: QuotaMiddleware,
    private urlSecurity?: DrawUrlSecurityOptions,
    private promptGuard: PromptModerationGuard = moderateCommandPrompt,
    private shutdownSignal?: AbortSignal
  ) {}

  private async logUrlScreening(
    interaction: ChatInputCommandInteraction,
    payload: {
      url: string;
      domain: string;
      action: 'allowed' | 'blocked' | 'skipped';
      reason: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<void> {
    if (!this.urlSecurity?.adminDb || !interaction.guildId) {
      return;
    }

    await this.urlSecurity.adminDb.logUrlSecurityEvent({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      channelId: interaction.channelId,
      url: payload.url,
      domain: payload.domain,
      action: payload.action,
      reason: payload.reason,
      metadata: payload.metadata
    });
  }

  private cleanupSessions(): void {
    const cutoff = Date.now() - DRAW_SESSION_TTL_MS;
    for (const [id, session] of this.sessions.entries()) {
      if (session.createdAt < cutoff) {
        this.sessions.delete(id);
      }
    }
  }

  private createControls(sessionId: string): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`draw_regen:${sessionId}`)
        .setLabel('Regenerate')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`draw_edit:${sessionId}`)
        .setLabel('Edit Prompt')
        .setStyle(ButtonStyle.Secondary)
    );
  }

  private formatImageError(
    error: unknown,
    context: 'generation' | 'regeneration' | 'edit'
  ): string {
    if (error instanceof Error && [classifierUnavailable, classifierDenied].includes(error.message))
      return error.message;
    if (
      error instanceof ImageModerationDeniedError ||
      (error instanceof Error && error.message === imageModerationUnavailable)
    )
      return error.message;
    if (error instanceof MediaQuotaDeniedError) return error.message;
    if (error instanceof ImageQuotaSettlementPendingError) {
      return 'The provider rejected this image. Credit settlement needs review. Contact a server administrator before retrying.';
    }
    if (error instanceof DiscordAPIError) {
      return error.code === RESTJSONErrorCodes.UnknownMessage
        ? 'The original Discord message is gone. Run /draw to start again.'
        : 'The image could not be delivered to Discord.';
    }
    if (error instanceof ImageModelRejectedBeforeGenerationError) {
      return `Image ${context} is unavailable for this model. Please contact an administrator.`;
    }
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    const status =
      cause && typeof cause === 'object' && 'status' in cause ? cause.status : undefined;
    const rawMessage = error instanceof Error ? error.message : '';
    const lowered = rawMessage.toLowerCase();

    if (lowered.includes('content moderation') || lowered.includes('moderation')) {
      return `Image ${context} was blocked by safety policy. Try safer wording and fewer sensitive details.`;
    }

    if (status === 401 || status === 403) {
      return `Image ${context} is unavailable because provider access needs attention. Please contact an administrator.`;
    }
    if (rawMessage.startsWith('Unsupported OpenAI image model configuration.')) {
      return `Image ${context} is unavailable due to configuration. Please contact an administrator.`;
    }
    if (
      status === 404 ||
      (status === 400 && /model.*(?:does not exist|not found)/i.test(rawMessage))
    ) {
      return `Image ${context} is unavailable for this model. Please contact an administrator.`;
    }
    if (
      cause instanceof Error &&
      ['TimeoutError', 'APIConnectionTimeoutError', 'AbortError'].includes(cause.name)
    ) {
      return `Image ${context} timed out. Please try again in a moment.`;
    }
    if (status === 429 || (typeof status === 'number' && status >= 500)) {
      return `Image ${context} is temporarily unavailable from the provider. Please try again later.`;
    }

    return `Image ${context} failed. Please try again in a moment.`;
  }

  private resolveModel(raw: string | null): DrawModelName | null {
    const candidate = raw ? resolveActiveOpenAIImageModel(raw) : defaultModels.openai.image;
    if (Object.hasOwn(DRAW_MODEL_CONFIG, candidate)) {
      return candidate as DrawModelName;
    }

    return null;
  }

  private calculateQuotaCost(args: {
    model: DrawModelName;
    quality: string;
    resolution: string;
    referenceCount: number;
  }): number {
    const config = DRAW_MODEL_CONFIG[args.model];
    const base = config.provider === 'openai' ? 1 : 2;
    const qualityBoost = config.supportsQuality && args.quality === 'high' ? 1 : 0;
    const resolutionBoost =
      config.supportsResolution && args.resolution.toLowerCase() === '2k' ? 1 : 0;
    const referenceBoost = Math.min(args.referenceCount, 2);
    return base + qualityBoost + resolutionBoost + referenceBoost;
  }

  private resolveEffectiveModel(model: DrawModelName): string {
    const config = DRAW_MODEL_CONFIG[model];
    const configured = this.registry.getConfiguredImageModel(config.provider);
    if (config.provider === 'openai') {
      if (configured === reportedModelIds.openaiImage) return configured;
      if (!configured || this.resolveModel(configured) === defaultModels.openai.image) {
        return defaultModels.openai.image;
      }
      logger.error('Unsupported OpenAI image model configuration', {
        expectedModel: defaultModels.openai.image
      });
      throw new Error(
        `Unsupported OpenAI image model configuration. Set OPENAI_IMAGE_MODEL to ${defaultModels.openai.image}.`
      );
    }
    return configured || model;
  }

  private async validateReferences(
    references: string[],
    model: DrawModelName,
    interaction: ChatInputCommandInteraction
  ): Promise<{ valid: boolean; reason?: string }> {
    const config = DRAW_MODEL_CONFIG[model];

    if (references.length > config.maxReferences) {
      return {
        valid: false,
        reason: `Model ${model} supports up to ${config.maxReferences} reference images.`
      };
    }

    for (const ref of references) {
      const screening = await screenExternalUrl(ref, {
        policy: this.urlSecurity?.policy
      });

      await this.logUrlScreening(interaction, {
        url: ref,
        domain: screening.domain,
        action: screening.allowed ? 'allowed' : 'blocked',
        reason: screening.reason
      });

      if (!screening.allowed) {
        return {
          valid: false,
          reason: `Reference URL blocked (${screening.reason}).`
        };
      }
    }

    return { valid: true };
  }

  private collectReferenceImages(interaction: ChatInputCommandInteraction): string[] {
    const references: string[] = [];
    const getAttachment = interaction.options.getAttachment?.bind(interaction.options);

    if (!getAttachment) {
      return references;
    }

    for (const key of ['reference1', 'reference2', 'reference3'] as const) {
      const attachment = getAttachment(key);
      if (!attachment) {
        continue;
      }

      const hasImageContentType = attachment.contentType?.startsWith('image/') === true;
      let hasImageExtension = false;

      if (!hasImageContentType) {
        try {
          const pathname = new URL(attachment.url).pathname.toLowerCase();
          hasImageExtension = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/.test(pathname);
        } catch {
          hasImageExtension = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(attachment.url);
        }
      }

      if (!hasImageContentType && !hasImageExtension) {
        continue;
      }

      references.push(attachment.url);
    }

    return references;
  }

  private async generateImage(
    session: {
      prompt: string;
      model: DrawModelName | (typeof legacyOpenAIImageModels)[number];
      size: string;
      quality: string;
      aspectRatio: string;
      resolution: string;
      references: string[];
    },
    traceContext: DrawTraceContext,
    interaction: ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction,
    signal: AbortSignal
  ): Promise<DrawGeneration> {
    const model = this.resolveModel(session.model);
    if (!model) throw new Error('Unsupported image model in draw session');
    const modelConfig = DRAW_MODEL_CONFIG[model];
    const provider = this.registry.getImageProvider(modelConfig.provider);
    if (!provider || provider.name !== modelConfig.provider) {
      throw new Error('The selected image provider is unavailable.');
    }

    const requestedModel = this.resolveEffectiveModel(model);
    const quotaCost = this.calculateQuotaCost({
      model,
      quality: session.quality,
      resolution: session.resolution,
      referenceCount: session.references.length
    });
    const options = {
      signal,
      model: requestedModel,
      quality: modelConfig.supportsQuality ? session.quality : undefined,
      size: modelConfig.supportsSize ? session.size : undefined,
      aspectRatio: modelConfig.supportsAspectRatio ? session.aspectRatio : undefined,
      resolution: modelConfig.supportsResolution ? session.resolution : undefined,
      referenceImages: session.references,
      action: session.references.length > 0 ? ('edit' as const) : ('generate' as const)
    };

    const generationMetadataInput = {
      guildId: traceContext?.guildId,
      channelId: traceContext?.channelId,
      interactionId: traceContext?.interactionId,
      messageType: traceContext?.messageType || 'slash-command',
      commandName: traceContext?.commandName || 'draw',
      provider: provider.name,
      model: requestedModel,
      adapter: provider.name,
      usesTools: false,
      supportsImages: true,
      supportsVideo: false,
      supportsAudio: false,
      isLocalModel: false
    };

    const result = await withLangfuseGeneration(
      {
        name: 'draw-image-generation',
        tags: buildLangfuseTags(generationMetadataInput),
        input: {
          promptPreview: summarizeTextForTrace(session.prompt),
          requestedModel: session.model,
          model: requestedModel,
          referenceCount: session.references.length,
          size: options.size,
          quality: options.quality,
          aspectRatio: options.aspectRatio,
          resolution: options.resolution,
          action: options.action
        },
        model: requestedModel,
        metadata: buildLangfuseTraceMetadata(generationMetadataInput)
      },
      async generation => {
        const providerResult = await executeCommandMedia(
          interaction,
          this.quotaMiddleware,
          'images',
          quotaCost,
          signal,
          () => provider.generateImage(session.prompt, options),
          provider.prepareImage?.bind(provider, session.prompt, options),
          image => {
            if (interaction.guildId && this.urlSecurity?.adminDb) {
              void this.urlSecurity.adminDb.logEvent({
                guildId: interaction.guildId,
                userId: interaction.user.id,
                eventType: 'provider_usage',
                command: 'draw',
                provider: provider.name,
                model: image.model || requestedModel,
                success: true,
                metadata: { requestedModel },
                ...image.imageUsage
              });
            }
          }
        );

        generation?.update({
          model: providerResult.model || requestedModel,
          output: {
            hasContent: Boolean(providerResult.url),
            revisedPromptApplied: Boolean(providerResult.revisedPrompt),
            moderationPassed: providerResult.moderationPassed === true,
            referenceCount: session.references.length
          },
          metadata: buildLangfuseTraceMetadata({
            ...generationMetadataInput,
            model: providerResult.model || requestedModel
          })
        });

        return providerResult;
      }
    );

    const mediaReply = await buildMediaReplyPayload(
      {
        kind: 'image',
        url: result.url,
        model: result.model || requestedModel,
        prompt: session.prompt,
        revisedPrompt: result.revisedPrompt,
        moderationPassed: result.moderationPassed,
        moderationFailure: result.moderationFailure
      },
      { signal }
    );
    signal.throwIfAborted();

    return {
      content: mediaReply.content,
      files: mediaReply.files,
      uploaded: mediaReply.uploaded,
      failureReason: mediaReply.failureReason
    };
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const signal = createTimedAbortSignal(180_000, this.shutdownSignal);
    signal.throwIfAborted();
    this.cleanupSessions();

    const prompt = interaction.options.getString('prompt', true);
    const availableProviders = this.registry.getAvailableProviders().image;
    const defaultModel =
      availableProviders.includes('xai') && !availableProviders.includes('openai')
        ? defaultModels.xai.image
        : defaultModels.openai.image;
    const model = this.resolveModel(interaction.options.getString('model') ?? defaultModel);
    if (!model) {
      await interaction.reply({
        content: 'This image model is no longer available. Choose a current model from /draw.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return;
    }
    const modelConfig = DRAW_MODEL_CONFIG[model];
    if (!availableProviders.includes(modelConfig.provider)) {
      await interaction.reply({
        content:
          'The selected image provider is unavailable. Choose a configured model from /draw.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return;
    }
    const unsupportedOption =
      modelConfig.provider === 'openai'
        ? interaction.options.getString('aspect-ratio') != null ||
          interaction.options.getString('resolution') != null
        : interaction.options.getString('size') != null ||
          interaction.options.getString('quality') != null;
    if (unsupportedOption) {
      await interaction.reply({
        content:
          'Those image options are not supported by the selected model. Remove them and try again.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return;
    }
    const size = interaction.options.getString('size') || '1024x1024';
    const quality = interaction.options.getString('quality') || 'auto';
    const aspectRatio = interaction.options.getString('aspect-ratio') || '1:1';
    const resolution = interaction.options.getString('resolution') || '1k';
    const references = this.collectReferenceImages(interaction);

    await interaction.deferReply();

    let promptDecision: Awaited<ReturnType<PromptModerationGuard>>;
    try {
      promptDecision = await this.promptGuard({
        prompt,
        guildId: interaction.guildId,
        userId: interaction.user.id,
        command: 'draw',
        phase: 'generate',
        signal
      });
    } catch (error) {
      if (signal.aborted) {
        if (!this.shutdownSignal?.aborted)
          await interaction.editReply({
            content: 'Image generation timed out. Please try again in a moment.',
            allowedMentions: { parse: [] }
          });
        return;
      }
      logger.error('Draw prompt moderation failed', {
        guildId: interaction.guildId,
        userId: interaction.user.id,
        error
      });
      await interaction.editReply({
        content: '⚠️ Prompt validation is temporarily unavailable. Please try again in a moment.',
        allowedMentions: { parse: [] }
      });
      return;
    }

    if (signal.aborted) {
      if (!this.shutdownSignal?.aborted)
        await interaction.editReply({
          content: 'Image generation timed out. Please try again in a moment.',
          allowedMentions: { parse: [] }
        });
      return;
    }
    if (!promptDecision.allowed) {
      await interaction.editReply({
        content: promptDecision.userMessage || '⚠️ Prompt blocked by content policy.',
        allowedMentions: { parse: [] }
      });
      return;
    }

    const effectivePrompt = promptDecision.processedPrompt;

    const referenceValidation = await this.validateReferences(references, model, interaction);
    if (signal.aborted) {
      if (!this.shutdownSignal?.aborted)
        await interaction.editReply({
          content: 'Image generation timed out. Please try again in a moment.',
          allowedMentions: { parse: [] }
        });
      return;
    }
    if (!referenceValidation.valid) {
      await interaction.editReply({
        content: `Unable to process references: ${referenceValidation.reason}`,
        allowedMentions: { parse: [] }
      });
      return;
    }

    try {
      const generation = await this.generateImage(
        {
          prompt: effectivePrompt,
          model,
          size,
          quality,
          aspectRatio,
          resolution,
          references
        },
        {
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          interactionId: interaction.id,
          messageType: 'slash-command',
          commandName: 'draw'
        },
        interaction,
        signal
      );

      const sessionId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const controls = this.createControls(sessionId);

      if (!generation.uploaded) {
        logger.warn('Draw inline upload unavailable', {
          guildId: interaction.guildId,
          userId: interaction.user.id,
          model,
          reason: generation.failureReason
        });
        await interaction.editReply({
          content:
            generation.content || 'Could not upload image inline. Please try again in a moment.',
          allowedMentions: { parse: [] }
        });
        return;
      }

      const responseMessage = await interaction.editReply({
        content: generation.content,
        embeds: [],
        files: generation.files,
        components: [controls],
        allowedMentions: { parse: [] }
      });

      this.sessions.set(sessionId, {
        id: sessionId,
        userId: interaction.user.id,
        channelId: interaction.channelId,
        messageId: responseMessage.id,
        createdAt: Date.now(),
        prompt: effectivePrompt,
        model,
        size,
        quality,
        aspectRatio,
        resolution,
        references
      });
    } catch (error) {
      if (
        signal.aborted &&
        (this.shutdownSignal?.aborted || !(error instanceof ImageQuotaSettlementPendingError))
      ) {
        if (!this.shutdownSignal?.aborted)
          await interaction.editReply({
            content: 'Image generation timed out. Please try again in a moment.',
            allowedMentions: { parse: [] }
          });
        return;
      }
      logger.error('Draw generation failed', {
        guildId: interaction.guildId,
        userId: interaction.user.id,
        model,
        errorType: error instanceof Error ? error.name : 'unknown'
      });
      await interaction.editReply({
        content: `Error generating image: ${this.formatImageError(error, 'generation')}`,
        allowedMentions: { parse: [] }
      });
    }
  }

  async handleButtonInteraction(interaction: ButtonInteraction): Promise<boolean> {
    if (!interaction.customId.startsWith('draw_')) {
      return false;
    }
    const signal = createTimedAbortSignal(180_000, this.shutdownSignal);
    signal.throwIfAborted();

    this.cleanupSessions();

    const [actionPart, sessionId] = interaction.customId.split(':');
    if (!actionPart || !sessionId) {
      await interaction.reply({
        content: 'Invalid draw action.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return true;
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      await interaction.reply({
        content: 'This draw session has expired. Run /draw again.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return true;
    }

    if (session.userId !== interaction.user.id) {
      await interaction.reply({
        content: 'Only the original requester can use these controls.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return true;
    }

    if (actionPart === 'draw_edit') {
      const modal = new ModalBuilder()
        .setCustomId(`draw_modal:${session.id}`)
        .setTitle('Edit Image');
      const promptInput = new TextInputBuilder()
        .setCustomId('draw_prompt')
        .setLabel('Updated prompt')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setValue(session.prompt.slice(0, 4000));
      const row = new ActionRowBuilder<TextInputBuilder>().addComponents(promptInput);
      modal.addComponents(row);
      await interaction.showModal(modal);
      return true;
    }

    if (actionPart !== 'draw_regen') {
      await interaction.reply({
        content: 'Unknown draw action.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return true;
    }

    await interaction.deferUpdate();

    try {
      const promptDecision = await this.promptGuard({
        prompt: session.prompt,
        guildId: interaction.guildId,
        userId: interaction.user.id,
        command: 'draw',
        phase: 'regenerate',
        signal
      });

      signal.throwIfAborted();
      if (!promptDecision.allowed) {
        await interaction.followUp({
          content: promptDecision.userMessage || '⚠️ Prompt blocked by content policy.',
          ephemeral: true,
          allowedMentions: { parse: [] }
        });
        return true;
      }

      const generation = await this.generateImage(
        {
          prompt: promptDecision.processedPrompt,
          model: session.model,
          size: session.size,
          quality: session.quality,
          aspectRatio: session.aspectRatio,
          resolution: session.resolution,
          references: session.references
        },
        {
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          interactionId: interaction.id,
          messageType: 'button-interaction',
          commandName: 'draw_regen'
        },
        interaction,
        signal
      );

      if (!generation.uploaded) {
        logger.warn('Draw regeneration inline upload unavailable', {
          guildId: interaction.guildId,
          userId: interaction.user.id,
          sessionId: session.id,
          reason: generation.failureReason
        });
        await interaction.followUp({
          content:
            generation.content || 'Could not upload image inline. Please try again in a moment.',
          ephemeral: true,
          allowedMentions: { parse: [] }
        });
        return true;
      }

      await interaction.message.edit({
        content: generation.content ?? null,
        embeds: [],
        files: generation.files,
        components: [this.createControls(session.id)],
        allowedMentions: { parse: [] }
      });

      session.createdAt = Date.now();
      session.prompt = promptDecision.processedPrompt;
      this.sessions.set(session.id, session);
    } catch (error) {
      if (
        signal.aborted &&
        (this.shutdownSignal?.aborted || !(error instanceof ImageQuotaSettlementPendingError))
      ) {
        if (!this.shutdownSignal?.aborted)
          await interaction.followUp({
            content: 'Image regeneration timed out. Please try again in a moment.',
            ephemeral: true,
            allowedMentions: { parse: [] }
          });
        return true;
      }
      logger.error('Draw regeneration failed', {
        guildId: interaction.guildId,
        userId: interaction.user.id,
        sessionId: session.id,
        errorType: error instanceof Error ? error.name : 'unknown'
      });
      await interaction.followUp({
        content: `Regeneration failed: ${this.formatImageError(error, 'regeneration')}`,
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
    }

    return true;
  }

  async handleModalSubmit(interaction: ModalSubmitInteraction): Promise<boolean> {
    if (!interaction.customId.startsWith('draw_modal:')) {
      return false;
    }
    const signal = createTimedAbortSignal(180_000, this.shutdownSignal);
    signal.throwIfAborted();

    this.cleanupSessions();

    const [, sessionId] = interaction.customId.split(':');
    if (!sessionId) {
      await interaction.reply({
        content: 'Invalid draw edit request.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return true;
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      await interaction.reply({
        content: 'This draw session has expired. Run /draw again.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return true;
    }

    if (session.userId !== interaction.user.id) {
      await interaction.reply({
        content: 'Only the original requester can edit this image.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return true;
    }

    const updatedPrompt = interaction.fields.getTextInputValue('draw_prompt').trim();
    if (!updatedPrompt) {
      await interaction.reply({
        content: 'Prompt cannot be empty.',
        ephemeral: true,
        allowedMentions: { parse: [] }
      });
      return true;
    }

    await interaction.deferReply({ ephemeral: true });
    try {
      const promptDecision = await this.promptGuard({
        prompt: updatedPrompt,
        guildId: interaction.guildId,
        userId: interaction.user.id,
        command: 'draw',
        phase: 'modal_edit',
        signal
      });

      signal.throwIfAborted();
      if (!promptDecision.allowed) {
        await interaction.editReply({
          content: promptDecision.userMessage || '⚠️ Prompt blocked by content policy.',
          allowedMentions: { parse: [] }
        });
        return true;
      }

      const generation = await this.generateImage(
        {
          prompt: promptDecision.processedPrompt,
          model: session.model,
          size: session.size,
          quality: session.quality,
          aspectRatio: session.aspectRatio,
          resolution: session.resolution,
          references: session.references
        },
        {
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          interactionId: interaction.id,
          messageType: 'button-interaction',
          commandName: 'draw_edit'
        },
        interaction,
        signal
      );

      if (!generation.uploaded) {
        logger.warn('Draw modal edit inline upload unavailable', {
          guildId: interaction.guildId,
          userId: interaction.user.id,
          sessionId: session.id,
          reason: generation.failureReason
        });
        await interaction.editReply({
          content:
            generation.content || 'Could not upload image inline. Please try again in a moment.',
          allowedMentions: { parse: [] }
        });
        return true;
      }

      const channel = interaction.channel;
      if (channel && 'messages' in channel) {
        try {
          const originalMessage = await channel.messages.fetch(session.messageId);
          signal.throwIfAborted();
          await originalMessage.edit({
            content: generation.content ?? null,
            embeds: [],
            files: generation.files,
            components: [this.createControls(session.id)],
            allowedMentions: { parse: [] }
          });
        } catch (error) {
          signal.throwIfAborted();
          logger.warn('Failed to edit original draw message after modal submit', {
            sessionId: session.id,
            messageId: session.messageId,
            errorType: error instanceof Error ? error.name : 'unknown'
          });
          throw error;
        }
      } else {
        throw new Error('Original image channel is unavailable');
      }

      signal.throwIfAborted();
      session.prompt = promptDecision.processedPrompt;
      session.createdAt = Date.now();
      this.sessions.set(session.id, session);
      await interaction.editReply({
        content: 'Image updated successfully.',
        allowedMentions: { parse: [] }
      });
    } catch (error) {
      if (
        signal.aborted &&
        (this.shutdownSignal?.aborted || !(error instanceof ImageQuotaSettlementPendingError))
      ) {
        if (!this.shutdownSignal?.aborted)
          await interaction.editReply({
            content: 'Image edit timed out. Please try again in a moment.',
            allowedMentions: { parse: [] }
          });
        return true;
      }
      logger.error('Draw modal edit failed', {
        guildId: interaction.guildId,
        userId: interaction.user.id,
        sessionId: session.id,
        errorType: error instanceof Error ? error.name : 'unknown'
      });
      await interaction.editReply({
        content: `Image edit failed: ${this.formatImageError(error, 'edit')}`,
        allowedMentions: { parse: [] }
      });
    }

    return true;
  }
}
