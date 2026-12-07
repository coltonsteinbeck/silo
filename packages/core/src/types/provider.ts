export interface Message {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface TextGenerationOptions {
  signal?: AbortSignal;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  reasoning?: {
    effort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh';
    type?: 'enabled' | 'budgeted';
    budget?: number; // reasoning tokens budget for faster responses
  };
}

export type TextGenerationFinishReason =
  'stop' | 'length' | 'content_filter' | 'tool_calls' | 'other';

export interface TextGenerationResponse {
  content: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    reasoningTokens?: number; // For models with extended thinking (OpenAI GPT-5.4+)
    cacheCreationTokens?: number; // Tokens written to cache
    cacheReadTokens?: number; // Tokens read from cache
  };
  model: string;
  provider?: string;
  requestedModel?: string;
  finishReason?: TextGenerationFinishReason;
  providerFinishReason?: string;
  thinking?: string; // Internal reasoning for models with extended thinking
}

export interface ImageGenerationOptions {
  signal?: AbortSignal;
  model?: string;
  size?: string;
  quality?: string;
  style?: string;
  aspectRatio?: string;
  resolution?: string;
  referenceImages?: string[];
  action?: 'auto' | 'generate' | 'edit';
  inputFidelity?: 'low' | 'high';
}

export interface ImageGenerationResponse {
  url: string;
  revisedPrompt?: string;
  model?: string;
  moderationPassed?: boolean;
  imageUsage?: {
    inputTokens: number;
    imageInputTokens: number;
    outputTokens: number;
  };
}

export interface VideoGenerationOptions {
  signal?: AbortSignal;
  model?: string;
  duration?: number;
  aspectRatio?: string;
  resolution?: string;
  referenceImages?: string[];
}

export interface VideoGenerationResponse {
  url: string;
  model?: string;
  duration?: number;
  moderationPassed?: boolean;
}

export interface ImageAnalysisOptions {
  model?: string;
  maxTokens?: number;
}

export interface ProviderCapabilities {
  vision: boolean;
  maxImagesPerRequest?: number;
  maxImageReferences?: number;
  maxVideoReferences?: number;
  videoGeneration?: boolean;
}

export interface ImageAnalysisResponse {
  content: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface WebSearchCitation {
  url: string;
  title?: string;
  startIndex?: number;
  endIndex?: number;
}

export interface WebSearchOptions {
  signal?: AbortSignal;
  model?: string;
  maxResults?: number;
}

export interface WebSearchResponse {
  refused?: boolean;
  searchCalls?: number;
  content: string;
  citations: WebSearchCitation[];
  model?: string;
  requestedModel?: string;
  usage?: TextGenerationResponse['usage'];
}

export interface BaseProvider {
  name: string;
  capabilities?: ProviderCapabilities;
  isConfigured(): boolean;
}

export interface TextProvider extends BaseProvider {
  generateText(
    messages: Message[],
    options?: TextGenerationOptions
  ): Promise<TextGenerationResponse>;
}

export interface ImageProvider extends BaseProvider {
  generateImage(prompt: string, options?: ImageGenerationOptions): Promise<ImageGenerationResponse>;
  prepareImage?(
    prompt: string,
    options?: ImageGenerationOptions
  ): Promise<() => Promise<ImageGenerationResponse>>;
  analyzeImage?(
    imageUrl: string,
    prompt: string,
    options?: ImageAnalysisOptions
  ): Promise<ImageAnalysisResponse>;
}

export interface VideoProvider extends BaseProvider {
  generateVideo(prompt: string, options?: VideoGenerationOptions): Promise<VideoGenerationResponse>;
}

export interface WebSearchProvider extends BaseProvider {
  searchWeb(query: string, options?: WebSearchOptions): Promise<WebSearchResponse>;
}

export interface EmbeddingProvider extends BaseProvider {
  generateEmbedding(text: string): Promise<number[]>;
  generateEmbeddings(texts: string[]): Promise<number[][]>;
}

export type ProviderType = 'text' | 'image' | 'video' | 'web_search' | 'embedding';
