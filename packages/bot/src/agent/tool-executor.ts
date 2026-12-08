import { calculateVideoQuotaCost } from '../services/media-quota';
import type { GuildMember } from 'discord.js';
import { ImageQuotaSettlementPendingError, type QuotaMiddleware } from '../middleware/quota';
import {
  ImageGenerationResponse,
  resolveActiveOpenAIImageModel,
  type ImageGenerationOptions,
  TextGenerationResponse,
  VideoGenerationResponse,
  type VideoProvider,
  WebSearchResponse
} from '@silo/core';
import { ProviderRegistry } from '../providers/registry';
import {
  moderateCommandPrompt,
  type PromptModerationGuard
} from '../security/command-prompt-moderation';
import { sanitizeDiscordMassMentions } from '../security/output-sanitizer';
import {
  ImageModelRejectedBeforeGenerationError,
  imageModerationUnavailable
} from '../providers/image-rejection';
import type { AgentToolRequest, AgentToolResult } from './types';

export interface AgentMediaResult {
  kind: 'image' | 'video';
  url: string;
  model?: string;
  prompt: string;
  revisedPrompt?: string;
  moderationPassed?: boolean;
  moderationFailure?: ImageGenerationResponse['moderationFailure'];
}

export interface AgentToolExecutionContext {
  registry: ProviderRegistry;
  preferredProviderName: string;
  guildId: string | null;
  userId: string;
  promptGuard?: PromptModerationGuard;
  onImageUsage?: (event: {
    provider: string;
    model?: string;
    requestedModel?: string;
    usage?: ImageGenerationResponse['imageUsage'];
  }) => void;
  onImageRejectionSettlement?: (pending: boolean) => void;
  referenceImages?: string[];
  signal?: AbortSignal;
  quota?: {
    middleware: Pick<QuotaMiddleware, 'executeReserved'>;
    operationKey: string;
    guildId: string;
    userId: string;
    member: GuildMember | null;
    referenceImageCount: number;
  };
}

export type AgentToolExecutor = (request: AgentToolRequest) => Promise<AgentToolExecutionResult>;

export type AgentToolExecutionResult =
  | (AgentToolResult & { status: 'skipped' | 'unsupported' | 'budget_exceeded' | 'error' })
  | {
      name: 'web_search';
      status: 'success';
      message: string;
      content: string;
      citations: WebSearchResponse['citations'];
      model?: string;
      usage?: TextGenerationResponse['usage'];
      query: string;
      provider?: string;
    }
  | {
      name: 'image_generation';
      status: 'success';
      message: string;
      media: AgentMediaResult;
      raw: ImageGenerationResponse;
    }
  | {
      name: 'video_generation';
      status: 'success';
      message: string;
      media: AgentMediaResult;
      raw: VideoGenerationResponse;
    };

function stringInput(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function numberInput(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function createProviderToolExecutor(context: AgentToolExecutionContext): AgentToolExecutor {
  const prepareImage = async (request: AgentToolRequest) => {
    const provider =
      context.registry.getImageProvider(context.preferredProviderName) ||
      context.registry.getImageProvider();
    const prompt = sanitizeDiscordMassMentions(stringInput(request.input?.prompt, ''));
    if (!prompt) throw new Error('Image generation requires a non-empty prompt.');
    const referenceImages = context.referenceImages ?? [];
    const action =
      request.input?.action === 'edit' || referenceImages.length > 0 ? 'edit' : 'generate';
    const configuredModel =
      stringInput(request.input?.model, '') ||
      context.registry.getConfiguredImageModel(provider.name);
    const model =
      configuredModel && provider.name === 'openai'
        ? resolveActiveOpenAIImageModel(configuredModel)
        : configuredModel;
    const options: ImageGenerationOptions = {
      model: model || undefined,
      referenceImages,
      action,
      signal: context.signal
    };
    const dispatch = provider.prepareImage
      ? await provider.prepareImage(prompt, options)
      : () => provider.generateImage(prompt, options);
    return { dispatch, prompt, model, provider: provider.name };
  };
  type PreparedImage = Awaited<ReturnType<typeof prepareImage>>;

  const prepareVideo = async (provider: VideoProvider, request: AgentToolRequest) => {
    const prompt = sanitizeDiscordMassMentions(stringInput(request.input?.prompt, ''));
    const model =
      stringInput(request.input?.model, '') ||
      context.registry.getConfiguredVideoModel(provider.name);
    const options = {
      model: model || undefined,
      duration: numberInput(request.input?.duration, 8),
      resolution: '480p',
      referenceImages: context.referenceImages ?? [],
      signal: context.signal
    };
    const dispatch = provider.prepareVideo
      ? await provider.prepareVideo(prompt, options)
      : () => provider.generateVideo(prompt, options);
    return { prompt, model, dispatch };
  };
  type PreparedVideo = Awaited<ReturnType<typeof prepareVideo>>;

  const execute = async (
    request: AgentToolRequest,
    preparedImage?: PreparedImage,
    video?: VideoProvider,
    preparedVideo?: PreparedVideo
  ): Promise<AgentToolExecutionResult> => {
    try {
      context.signal?.throwIfAborted();
      if (request.name === 'web_search') {
        return {
          name: request.name,
          status: 'unsupported',
          message: 'Web search requires an explicit search command.'
        };
      }

      if (request.name === 'image_generation') {
        const { dispatch, prompt, model, provider } =
          preparedImage ?? (await prepareImage(request));
        const result = await dispatch();
        context.onImageUsage?.({
          provider,
          model: result.model || model,
          requestedModel: model,
          usage: result.imageUsage
        });
        context.signal?.throwIfAborted();

        if (result.moderationPassed !== true) {
          return {
            name: 'image_generation',
            status: 'error',
            message:
              result.moderationFailure === 'unavailable'
                ? imageModerationUnavailable
                : 'Media generation was blocked by safety checks.'
          };
        }

        return {
          name: 'image_generation',
          status: 'success',
          message: 'Image generation completed.',
          media: {
            kind: 'image',
            url: result.url,
            model: result.model || model,
            prompt,
            revisedPrompt: result.revisedPrompt,
            moderationPassed: result.moderationPassed
          },
          raw: result
        };
      }

      if (request.name === 'video_generation' && video) {
        const { dispatch, prompt, model } = preparedVideo ?? (await prepareVideo(video, request));
        const result = await dispatch();
        context.signal?.throwIfAborted();

        if (result.moderationPassed !== true) {
          return {
            name: 'video_generation',
            status: 'error',
            message: 'Media generation was blocked by safety checks.'
          };
        }

        return {
          name: 'video_generation',
          status: 'success',
          message: 'Video generation completed.',
          media: {
            kind: 'video',
            url: result.url,
            model: result.model || model,
            prompt,
            moderationPassed: result.moderationPassed
          },
          raw: result
        };
      }

      return {
        name: request.name,
        status: 'unsupported',
        message: `Tool ${request.name} is not supported by the selected provider/model.`
      };
    } catch (error) {
      if (preparedImage && error instanceof ImageModelRejectedBeforeGenerationError) throw error;
      return {
        name: request.name,
        status: 'error',
        message: error instanceof Error ? error.message : 'Tool execution failed.'
      };
    }
  };

  return async request => {
    context.signal?.throwIfAborted();
    const quota = context.quota;
    if (request.name !== 'image_generation' && request.name !== 'video_generation') {
      return execute(request);
    }
    const video =
      request.name === 'video_generation'
        ? (context.registry.getVideoProvider(
            stringInput(request.input?.provider, context.preferredProviderName)
          ) ?? context.registry.getVideoProvider())
        : undefined;
    if (request.name === 'video_generation' && !video)
      return {
        name: request.name,
        status: 'unsupported',
        message: 'Tool video_generation is not supported by the selected provider/model.'
      };
    if (!context.guildId) {
      return {
        name: request.name,
        status: 'error',
        message: 'Media generation requires a guild context for prompt safety checks.'
      };
    }
    try {
      const decision = await (context.promptGuard ?? moderateCommandPrompt)({
        prompt: stringInput(request.input?.prompt, ''),
        guildId: context.guildId,
        userId: context.userId,
        command: request.name === 'image_generation' ? 'draw' : 'video',
        phase: 'generate',
        signal: context.signal
      });
      context.signal?.throwIfAborted();
      if (decision.failed || decision.allowed !== true || !decision.processedPrompt?.trim()) {
        return {
          name: request.name,
          status: 'error',
          message: decision.failed
            ? 'Media prompt moderation unavailable.'
            : 'Media prompt blocked by safety checks.'
        };
      }
      request = { ...request, input: { ...request.input, prompt: decision.processedPrompt } };
    } catch {
      context.signal?.throwIfAborted();
      return {
        name: request.name,
        status: 'error',
        message: 'Media prompt moderation unavailable.'
      };
    }
    if (!quota) return execute(request, undefined, video ?? undefined);
    if (!quota.member) {
      return {
        name: request.name,
        status: 'error',
        message: 'Media generation requires a guild member context for quota checks.'
      };
    }
    let cost: number;
    try {
      cost =
        request.name === 'image_generation'
          ? 1 + quota.referenceImageCount
          : calculateVideoQuotaCost(
              numberInput(request.input?.duration, 8),
              '480p',
              quota.referenceImageCount
            );
    } catch (error) {
      return { name: request.name, status: 'error', message: (error as Error).message };
    }
    let preparedImage: PreparedImage | undefined;
    let preparedVideo: PreparedVideo | undefined;
    try {
      const result = await quota.middleware.executeReserved({
        operationKey: `${quota.operationKey}:${request.name}`,
        guildId: quota.guildId,
        userId: quota.userId,
        member: quota.member,
        usageType: request.name === 'image_generation' ? 'images' : 'video_tokens',
        requestedAmount: cost,
        signal: context.signal,
        onImageRejectionSettlement: context.onImageRejectionSettlement,
        beforeAttempt: async () => {
          context.signal?.throwIfAborted();
          if (request.name === 'image_generation') preparedImage = await prepareImage(request);
          if (video) preparedVideo = await prepareVideo(video, request);
          context.signal?.throwIfAborted();
        },
        execute: () => execute(request, preparedImage, video ?? undefined, preparedVideo),
        // A returned error may follow billable work; retain the fixed reservation.
        getActualAmount: () => cost
      });
      return result.allowed
        ? result.value
        : { name: request.name, status: 'error', message: result.reason };
    } catch (error) {
      if (error instanceof ImageQuotaSettlementPendingError) {
        context.onImageRejectionSettlement?.(true);
      } else {
        context.signal?.throwIfAborted();
      }
      return {
        name: request.name,
        status: 'error',
        message: error instanceof Error ? error.message : 'Tool execution failed.'
      };
    }
  };
}
