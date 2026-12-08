import {
  Client,
  credentials,
  Metadata,
  status,
  type ClientUnaryCall,
  type ServiceError
} from '@grpc/grpc-js';
import { parse } from 'protobufjs';
import type { ImageGenerationOptions, ImageGenerationResponse } from '@silo/core';

// Modified wire-schema projection of xAI's Image.GenerateImage contract.
// Copyright 2025 X.AI LLC, Apache-2.0 (see packages/bot/licenses/xai-proto-LICENSE.txt).
// https://github.com/xai-org/xai-proto/blob/7c1372fe5dcf2454da086ed8926ff2bab3586775/proto/xai/api/v1/image.proto
const { root } = parse(`
  syntax = "proto3";
  message ImageUrlContent { string image_url = 1; int32 detail = 2; }
  message GenerateImageRequest {
    string prompt = 1; string model = 2; optional int32 n = 3;
    ImageUrlContent image = 5; int32 format = 11; optional int32 aspect_ratio = 14;
    optional int32 resolution = 15; repeated ImageUrlContent images = 17;
  }
  message GeneratedImage {
    oneof image { string base64 = 1; string url = 3; }
    bool respect_moderation = 4;
  }
  message ImageResponse { repeated GeneratedImage images = 1; string model = 2; }
`);
const requestType = root.lookupType('GenerateImageRequest');
const responseType = root.lookupType('ImageResponse');
const aspectRatios: Readonly<Record<string, number>> = {
  '1:1': 1,
  '3:4': 2,
  '4:3': 3,
  '9:16': 4,
  '16:9': 5,
  '2:3': 6,
  '3:2': 7,
  auto: 8,
  '9:19.5': 9,
  '19.5:9': 10,
  '9:20': 11,
  '20:9': 12,
  '1:2': 13,
  '2:1': 14
};
const resolutions: Readonly<Record<string, number>> = { '1k': 1, '2k': 2 };
type NativeImageResponse = {
  images?: Array<{ url?: string; respectModeration?: boolean }>;
  model?: string;
};
const maxRequestBytes = 20 * 1024 * 1024;
const maxResponseBytes = 128 * 1024;
const statusCodes = {
  [status.INVALID_ARGUMENT]: 400,
  [status.NOT_FOUND]: 404,
  [status.UNAUTHENTICATED]: 401,
  [status.PERMISSION_DENIED]: 403,
  [status.RESOURCE_EXHAUSTED]: 429,
  [status.DEADLINE_EXCEEDED]: 504,
  [status.UNAVAILABLE]: 503
};
function providerError(error: ServiceError): Error {
  const httpStatus = Object.hasOwn(statusCodes, error.code)
    ? statusCodes[error.code as keyof typeof statusCodes]
    : undefined;
  if (/moderation/i.test(error.details)) {
    return Object.assign(
      new Error(
        'xAI rejected this image request due to content moderation. Try a safer, less explicit prompt or edit instruction.'
      ),
      { status: httpStatus, refused: true }
    );
  }
  return Object.assign(new Error(`xAI image API error (${status[error.code] ?? 'UNKNOWN'})`), {
    status: httpStatus
  });
}

export function prepareNativeXaiImage(
  apiKey: string,
  model: string,
  prompt: string,
  options?: ImageGenerationOptions
): () => Promise<ImageGenerationResponse> {
  // grpc-js includes an invalid metadata value in its validation error.
  if (!/^[!-~]+$/.test(apiKey)) throw new Error('Invalid xAI API key format');
  const references = options?.referenceImages ?? [];
  const aspect = options?.aspectRatio;
  const resolution = options?.resolution?.trim().toLowerCase();
  if (aspect && !Object.hasOwn(aspectRatios, aspect))
    throw new Error('Unsupported xAI image aspect ratio');
  if (resolution && !Object.hasOwn(resolutions, resolution))
    throw new Error('Unsupported xAI image resolution');
  // protobufjs allocates while encoding. Check unframed strings before building the wire buffer.
  const contentBytes = references.reduce(
    (sum, ref) => sum + Buffer.byteLength(ref),
    Buffer.byteLength(model) + Buffer.byteLength(prompt)
  );
  if (contentBytes > maxRequestBytes) throw new Error('xAI image request exceeds size limit');
  const sources = references.map(imageUrl => ({ imageUrl, detail: 1 }));
  const request = {
    model,
    prompt,
    n: 1,
    format: 2,
    ...(aspect && { aspectRatio: aspectRatios[aspect] }),
    ...(resolution && { resolution: resolutions[resolution] }),
    ...(sources.length === 1 ? { image: sources[0] } : { images: sources })
  };
  const wire = requestType.encode(request);
  if (wire.len > maxRequestBytes) throw new Error('xAI image request exceeds size limit');
  const bytes = wire.finish();
  const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signal = options?.signal;
  return async () => {
    signal?.throwIfAborted();
    const client = new Client('api.x.ai:443', credentials.createSsl(), {
      'grpc.enable_retries': 0,
      'grpc.enable_http_proxy': 0,
      'grpc.service_config_disable_resolution': 1,
      'grpc.max_concurrent_streams': 1,
      'grpc-node.max_session_memory': 4,
      'grpc.max_send_message_length': maxRequestBytes,
      'grpc.max_receive_message_length': maxResponseBytes
    });
    const metadata = new Metadata();
    metadata.set('authorization', `Bearer ${apiKey}`);
    let call: ClientUnaryCall | undefined;
    const onAbort = () => call?.cancel();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await new Promise<NativeImageResponse>((resolve, reject) => {
        call = client.makeUnaryRequest(
          '/xai_api.Image/GenerateImage',
          value => value,
          buffer => responseType.toObject(responseType.decode(buffer)) as NativeImageResponse,
          payload,
          metadata,
          { deadline: Date.now() + 180_000 },
          (error, value) => {
            if (error) reject(signal?.aborted ? signal.reason : providerError(error));
            else if (value) resolve(value);
            else reject(new Error('xAI returned an empty image response'));
          }
        );
        if (signal?.aborted) onAbort();
      });
      const entry = result.images?.[0];
      if (result.images?.length !== 1 || entry?.respectModeration !== true) {
        throw new Error('xAI did not confirm image output moderation');
      }
      if (!entry.url) throw new Error('xAI image generation returned no URL');
      return { url: entry.url, model: result.model?.trim() || model, moderationPassed: true };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      client.close();
    }
  };
}
