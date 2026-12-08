import OpenAI from 'openai';
import { readBoundedResponseBody } from '../services/public-fetch';
import { defaultModels } from '@silo/core';
import { assessProviderUsage, SEARCH_OUTPUT_TOKEN_LIMIT } from './usage';
import type {
  TextProvider,
  ImageProvider,
  VideoProvider,
  Message,
  TextGenerationOptions,
  TextGenerationResponse,
  ImageGenerationOptions,
  ImageGenerationResponse,
  VideoGenerationOptions,
  VideoGenerationResponse,
  ImageAnalysisOptions,
  ImageAnalysisResponse,
  WebSearchOptions,
  WebSearchProvider,
  WebSearchResponse
} from '@silo/core';
import { prepareNativeXaiImage } from './xai-native-image';
import { normalizeTextGenerationFinishReason } from './finish-reason';

// These endpoints return JSON metadata and text. Image and video bytes are downloaded separately.
async function fetchXaiMetadata(...args: Parameters<typeof fetch>): Promise<Response> {
  const response = await fetch(...args);
  const bytes = await readBoundedResponseBody(
    response,
    response.ok ? 2 * 1024 * 1024 : 64 * 1024
  ).catch(error => {
    if (response.ok) throw error;
    return null;
  });
  return new Response(bytes?.toString('utf8') || null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

interface XAIErrorResponse {
  error?: string | { message?: string };
  message?: string;
  detail?: string;
}

interface XAIImageEntry {
  url?: string;
  revised_prompt?: string;
  model?: string;
  respect_moderation?: boolean;
}

interface XAIImageResponse extends XAIImageEntry {
  data?: XAIImageEntry[];
  images?: XAIImageEntry[];
  image?: XAIImageEntry;
}

interface XAIVideoStatusResponse {
  status?: string;
  model?: string;
  video?: {
    url?: string;
    duration?: number;
    respect_moderation?: boolean;
  };
  error?: string | { message?: string };
}

interface XAIResponsesAnnotation {
  type?: string;
  url?: string;
  title?: string;
  start_index?: number;
  end_index?: number;
}

interface XAIResponsesContentItem {
  type?: string;
  text?: string;
  annotations?: XAIResponsesAnnotation[];
}

interface XAIResponsesOutputItem {
  type?: string;
  content?: XAIResponsesContentItem[];
}

interface XAIResponsesRequest {
  max_output_tokens: number;
  max_tool_calls: number;
  max_turns: number;
  store: false;
  model: string;
  input: Array<{
    role: 'user';
    content: string;
  }>;
  tools: Array<{
    type: 'web_search';
  }>;
  stream: false;
}

interface XAIUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number | null } | null;
  output_tokens_details?: { reasoning_tokens?: number | null } | null;
}

function normalizeXAIUsage(usage: XAIUsage | undefined) {
  if (!usage) return undefined;
  const promptTokens = usage.input_tokens ?? usage.prompt_tokens;
  const completionTokens = usage.output_tokens ?? usage.completion_tokens;
  const totalTokens = usage.total_tokens;
  // xAI's legacy completion counter excludes separately billed reasoning tokens.
  // Responses output_tokens is already the aggregate output counter.
  const reasoningTokens =
    usage.output_tokens_details?.reasoning_tokens ??
    usage.completion_tokens_details?.reasoning_tokens ??
    undefined;
  return {
    promptTokens,
    completionTokens:
      usage.output_tokens ??
      (typeof completionTokens === 'number' &&
      Number.isSafeInteger(completionTokens) &&
      completionTokens >= 0 &&
      typeof reasoningTokens === 'number'
        ? completionTokens + reasoningTokens
        : completionTokens),
    totalTokens,
    ...(reasoningTokens !== undefined && { reasoningTokens })
  };
}

interface XAIResponsesResult {
  output_text?: string;
  output?: XAIResponsesOutputItem[];
  model?: string;
  usage?: XAIUsage;
}

function assertValidXAIResponsesRequest(request: XAIResponsesRequest): void {
  if (!request.model.trim()) {
    throw new Error('xAI web search requires a model');
  }

  for (const tool of request.tools) {
    if (tool.type !== 'web_search') {
      throw new Error(`Unsupported xAI responses tool type: ${String(tool.type)}`);
    }
  }
}

/**
 * xAI/Grok provider using OpenAI-compatible API
 * https://docs.x.ai/api
 * Supports text generation and image understanding.
 */
export class XAIProvider implements TextProvider, ImageProvider, VideoProvider, WebSearchProvider {
  name = 'xai';
  capabilities = {
    vision: true,
    maxImagesPerRequest: 1,
    maxImageReferences: 5,
    maxVideoReferences: 7,
    videoGeneration: true
  };
  private client: OpenAI | null = null;
  private apiKey: string | null = null;
  private baseUrl: string;
  private defaultModel: string;
  private defaultImageModel: string;
  private defaultVideoModel: string;

  constructor(
    apiKey?: string,
    model: string = defaultModels.xai.text,
    imageModel: string = defaultModels.xai.image,
    videoModel: string = defaultModels.xai.video,
    baseURL: string = defaultModels.xai.baseURL
  ) {
    this.defaultModel = model;
    this.defaultImageModel = imageModel;
    this.defaultVideoModel = videoModel;
    this.baseUrl = baseURL.replace(/\/$/, '');
    if (apiKey) {
      this.apiKey = apiKey;
      this.client = new OpenAI({
        apiKey,
        baseURL: this.baseUrl,
        fetch: fetchXaiMetadata,
        timeout: 60000
      });
    }
  }

  isConfigured(): boolean {
    return !!this.client;
  }

  async generateText(
    messages: Message[],
    options?: TextGenerationOptions
  ): Promise<TextGenerationResponse> {
    if (!this.client) {
      throw new Error('xAI provider not configured');
    }

    const maxOutputTokens = options?.maxTokens ?? 1024;
    const response = await this.client.chat.completions.create(
      {
        model: options?.model || this.defaultModel,
        messages: messages.map(m => ({
          role: m.role,
          content: m.content
        })),
        temperature: options?.temperature ?? 0.8,
        max_tokens: maxOutputTokens,
        stream: false,
        ...(options?.reasoning?.effort ? { reasoning_effort: options.reasoning.effort } : {})
      },
      { signal: options?.signal, maxRetries: 0 }
    );

    const choice = response.choices[0];
    if (!choice?.message?.content) {
      throw new Error('No response from xAI');
    }

    return {
      content: choice.message.content,
      ...assessProviderUsage(normalizeXAIUsage(response.usage), {
        provider: this.name,
        model: response.model,
        maxOutputTokens
      }),
      model: response.model,
      finishReason: normalizeTextGenerationFinishReason(choice.finish_reason),
      providerFinishReason: choice.finish_reason || undefined
    };
  }

  private async requestJson<T>(
    path: string,
    init: NonNullable<Parameters<typeof fetch>[1]>,
    timeoutMs = 30_000
  ): Promise<T> {
    if (!this.apiKey) {
      throw new Error('xAI provider not configured');
    }

    const response = await fetchXaiMetadata(`${this.baseUrl}${path}`, {
      ...init,
      signal: AbortSignal.any([
        AbortSignal.timeout(timeoutMs),
        ...(init.signal ? [init.signal] : [])
      ]),
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
        ...(init.headers || {})
      }
    });

    if (!response.ok) {
      const body = await response.text();

      let parsedBody: XAIErrorResponse | undefined;
      try {
        parsedBody = JSON.parse(body) as XAIErrorResponse;
      } catch {
        parsedBody = undefined;
      }

      const parsedError =
        (typeof parsedBody?.error === 'string' ? parsedBody.error : parsedBody?.error?.message) ||
        parsedBody?.message ||
        parsedBody?.detail;

      if (typeof parsedError === 'string') {
        const lowered = parsedError.toLowerCase();
        if (lowered.includes('content moderation') || lowered.includes('moderation')) {
          throw Object.assign(
            new Error(
              'xAI rejected this image request due to content moderation. Try a safer, less explicit prompt or edit instruction.'
            ),
            { status: response.status, refused: true }
          );
        }
      }

      throw Object.assign(new Error(`xAI API error (${response.status})`), {
        status: response.status
      });
    }

    return (await response.json()) as T;
  }

  private normalizeResolution(resolution: string): string {
    const normalized = resolution.trim().toLowerCase();
    return normalized;
  }

  async generateImage(
    prompt: string,
    options?: ImageGenerationOptions
  ): Promise<ImageGenerationResponse> {
    return (await this.prepareImage(prompt, options))();
  }

  async prepareImage(
    prompt: string,
    options?: ImageGenerationOptions
  ): Promise<() => Promise<ImageGenerationResponse>> {
    options?.signal?.throwIfAborted();
    if (!this.apiKey) throw new Error('xAI provider not configured');
    if ((options?.referenceImages?.length ?? 0) > 5) throw new Error('Too many reference images');
    if (this.baseUrl === defaultModels.xai.baseURL) {
      return prepareNativeXaiImage(
        this.apiKey,
        options?.model || this.defaultImageModel,
        prompt,
        options
      );
    }
    // Keep custom REST deployments on the explicitly configured origin.
    return () => this.generateRestImage(prompt, options);
  }

  private async generateRestImage(
    prompt: string,
    options?: ImageGenerationOptions
  ): Promise<ImageGenerationResponse> {
    const references = options?.referenceImages || [];

    const payload: {
      model: string;
      prompt: string;
      response_format: 'url';
      aspect_ratio?: string;
      resolution?: string;
      image?: { url: string; type: 'image_url' };
      images?: Array<{ url: string; type: 'image_url' }>;
    } = {
      model: options?.model || this.defaultImageModel,
      prompt,
      response_format: 'url'
    };

    if (options?.aspectRatio) {
      payload.aspect_ratio = options.aspectRatio;
    }
    if (options?.resolution) {
      payload.resolution = this.normalizeResolution(options.resolution);
    }

    if (references.length === 1) {
      payload.image = { url: references[0]!, type: 'image_url' };
    } else if (references.length > 1) {
      payload.images = references.map(url => ({ url, type: 'image_url' }));
    }

    const response = await this.requestJson<XAIImageResponse>(
      references.length ? '/images/edits' : '/images/generations',
      {
        signal: options?.signal,
        method: 'POST',
        body: JSON.stringify(payload)
      },
      180_000
    );

    const imageEntry = response.data?.[0] || response.images?.[0] || response.image || response;
    const url = imageEntry.url;

    if (!url || typeof url !== 'string') {
      throw new Error('xAI image generation returned no URL');
    }

    const reportedModel = [imageEntry?.model, response.model].find(
      model => typeof model === 'string' && model.trim()
    );
    return {
      url,
      revisedPrompt: imageEntry?.revised_prompt,
      model: reportedModel?.trim() || payload.model,
      moderationPassed: imageEntry.respect_moderation === true
    };
  }

  async generateVideo(
    prompt: string,
    options?: VideoGenerationOptions
  ): Promise<VideoGenerationResponse> {
    const signal = AbortSignal.any([
      AbortSignal.timeout(12 * 60 * 1000),
      ...(options?.signal ? [options.signal] : [])
    ]);
    const payload: {
      model: string;
      prompt: string;
      duration: number;
      aspect_ratio?: string;
      resolution?: string;
      image?: { url: string };
      reference_images?: Array<{ url: string }>;
    } = {
      model: options?.model || this.defaultVideoModel,
      prompt,
      duration: options?.duration ?? 8
    };

    if (options?.aspectRatio) {
      payload.aspect_ratio = options.aspectRatio;
    }
    if (options?.resolution) {
      payload.resolution = this.normalizeResolution(options.resolution);
    }

    const references = options?.referenceImages || [];
    if (references.length === 1) {
      payload.image = { url: references[0]! };
    } else if (references.length > 1) {
      payload.reference_images = references.map(url => ({ url }));
    }

    const start = await this.requestJson<{ request_id?: string }>('/videos/generations', {
      signal,
      method: 'POST',
      body: JSON.stringify(payload)
    });

    const requestId = start.request_id;
    if (!requestId) {
      throw new Error('xAI video generation did not return request_id');
    }

    const timeoutMs = 12 * 60 * 1000;
    const pollIntervalMs = 2500;
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      const status = await this.requestJson<XAIVideoStatusResponse>(
        `/videos/${encodeURIComponent(requestId)}`,
        {
          signal,
          method: 'GET'
        }
      );

      const state = String(status?.status || '').toLowerCase();
      if (state === 'done') {
        const video = status.video || {};
        const url = video.url;
        if (!url || typeof url !== 'string') {
          throw new Error('xAI video generation completed without a URL');
        }

        return {
          url,
          model: status.model || payload.model,
          duration: typeof video.duration === 'number' ? video.duration : undefined,
          moderationPassed: video.respect_moderation === true
        };
      }

      if (state === 'failed') {
        throw new Error('xAI video generation failed');
      }

      if (state === 'expired') {
        throw new Error('xAI video generation request expired');
      }

      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', cancel);
          resolve();
        }, pollIntervalMs);
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
      });
    }

    throw new Error('xAI video generation timed out');
  }

  async searchWeb(query: string, options?: WebSearchOptions): Promise<WebSearchResponse> {
    options?.signal?.throwIfAborted();
    const request: XAIResponsesRequest = {
      model: options?.model?.trim() || this.defaultModel,
      input: [{ role: 'user', content: query }],
      tools: [{ type: 'web_search' }],
      max_output_tokens: SEARCH_OUTPUT_TOKEN_LIMIT,
      max_tool_calls: 2,
      max_turns: 2,
      store: false,
      stream: false
    };

    assertValidXAIResponsesRequest(request);

    const response = await this.requestJson<XAIResponsesResult>('/responses', {
      signal: options?.signal,
      method: 'POST',
      body: JSON.stringify(request)
    });

    const outputText =
      response.output_text ||
      (response.output || [])
        .flatMap(item => item.content || [])
        .map(item => item.text || '')
        .join('')
        .trim();

    const citations = (response.output || [])
      .flatMap(item => item.content || [])
      .flatMap(item => item.annotations || [])
      .filter(annotation => Boolean(annotation.url))
      .slice(0, options?.maxResults || 5)
      .map(annotation => ({
        url: annotation.url as string,
        title: annotation.title,
        startIndex: annotation.start_index,
        endIndex: annotation.end_index
      }));

    return {
      content: outputText,
      refused: (response.output || []).some(item =>
        (item.content || []).some(content => content.type === 'refusal')
      ),
      searchCalls: response.output?.filter(item => item.type === 'web_search_call').length,
      citations,
      model: response.model || request.model,
      requestedModel: request.model,
      ...assessProviderUsage(normalizeXAIUsage(response.usage), {
        provider: this.name,
        model: response.model || request.model,
        maxOutputTokens: request.max_output_tokens
      })
    };
  }

  async analyzeImage(
    imageUrl: string,
    prompt: string,
    options?: ImageAnalysisOptions
  ): Promise<ImageAnalysisResponse> {
    if (!this.client) {
      throw new Error('xAI provider not configured');
    }

    const maxOutputTokens = options?.maxTokens ?? 1024;
    const response = await this.client.chat.completions.create({
      model: options?.model || this.defaultModel,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image_url' as const,
              image_url: {
                url: imageUrl,
                detail: 'high' as const
              }
            },
            {
              type: 'text' as const,
              text: prompt
            }
          ]
        }
      ],
      max_tokens: maxOutputTokens,
      stream: false
    } as any);

    const choice = response.choices[0];
    if (!choice?.message?.content) {
      throw new Error('No response from xAI vision');
    }

    return {
      content: choice.message.content,
      ...assessProviderUsage(normalizeXAIUsage(response.usage), {
        provider: this.name,
        model: response.model,
        maxOutputTokens
      })
    };
  }
}
