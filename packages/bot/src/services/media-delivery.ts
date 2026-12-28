import { ResponseSizeLimitError } from './public-fetch';
import { imageModerationUnavailable } from '../providers/image-rejection';
import { localMediaSafety, unavailable, denied } from './local-media-safety';
import { downloadMedia, readBoundedMediaResponse } from './media-download';
import { AttachmentBuilder } from 'discord.js';
import type { AgentMediaResult } from '../agent/tool-executor';

export const DEFAULT_INLINE_MEDIA_LIMIT_BYTES = 24 * 1024 * 1024;

export interface MediaReplyPayload {
  content?: string;
  files: AttachmentBuilder[];
  uploaded: boolean;
  failureReason?: string;
}

export interface MediaDeliveryOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  maxBytes?: number;
  now?: () => number;
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v']);

function failureMessage(kind: AgentMediaResult['kind']): string {
  return `Could not upload ${kind} inline. Please try again in a moment.`;
}

// A text-only fallback cannot vouch for an attachment.
export function claimsImageDelivery(text: string, incomingImageQuestion = ''): boolean {
  if (
    /^(?:did|is|was) (?:my |the )?(?:image|photo|picture) attach(?:ed)?[?.!]*$/i.test(
      incomingImageQuestion.trim()
    ) &&
    /^your image is attached[.!]?$/i.test(text.trim())
  )
    return false;
  return /(?:^|[.!?]\s+)(?:here(?:['’]s| is) (?:your|the) (?:generated )?(?:image|picture|photo)|(?:your )?image (?:is )?(?:generated|attached|sent)|i(?:['’]ve| have)? (?:attached|sent|uploaded|generated) (?:your|the|an) (?:image|picture|photo))(?=\s*(?:[.!:,]|$)| (?:of|successfully|for you)\b)/im.test(
    text.trim()
  );
}

export function resolveDeliverableMediaResult(
  media: AgentMediaResult | null | undefined,
  outputBlockedBySafety: boolean
): AgentMediaResult | null {
  if (outputBlockedBySafety || media?.moderationPassed !== true) {
    return null;
  }

  return media || null;
}

export function inferMediaExtension(
  kind: AgentMediaResult['kind'],
  url: string,
  contentType?: string
): string {
  const lowerType = (contentType || '').toLowerCase();
  if (lowerType.includes('png')) return 'png';
  if (lowerType.includes('jpeg') || lowerType.includes('jpg')) return 'jpg';
  if (lowerType.includes('webp')) return 'webp';
  if (lowerType.includes('gif')) return 'gif';
  if (lowerType.includes('mp4')) return 'mp4';
  if (lowerType.includes('webm')) return 'webm';
  if (lowerType.includes('quicktime')) return 'mov';

  const pathPart = url.split('?')[0] || '';
  const ext = pathPart.split('.').pop()?.toLowerCase();
  if (ext) {
    const allowed = kind === 'image' ? IMAGE_EXTENSIONS : VIDEO_EXTENSIONS;
    if (allowed.has(ext)) {
      return ext;
    }
  }

  return kind === 'image' ? 'png' : 'mp4';
}

function buildAttachment(
  media: AgentMediaResult,
  buffer: Buffer,
  extension: string,
  now: () => number
): AttachmentBuilder {
  const prefix = media.kind === 'image' ? 'agent-image' : 'agent-video';
  return new AttachmentBuilder(buffer, { name: `${prefix}-${now()}.${extension}` });
}

export async function buildMediaReplyPayload(
  media: AgentMediaResult,
  options: MediaDeliveryOptions = {}
): Promise<MediaReplyPayload> {
  options.signal?.throwIfAborted();
  if (media.moderationPassed !== true) {
    return {
      content:
        media.moderationFailure === 'unavailable'
          ? imageModerationUnavailable
          : 'Media generation was blocked by safety checks.',
      files: [],
      uploaded: false,
      failureReason:
        media.moderationFailure === 'unavailable'
          ? 'provider moderation unavailable'
          : 'provider moderation rejected media'
    };
  }
  const maxBytes = Math.min(
    options.maxBytes ?? DEFAULT_INLINE_MEDIA_LIMIT_BYTES,
    DEFAULT_INLINE_MEDIA_LIMIT_BYTES
  );
  try {
    const artifact =
      options.fetchImpl && !media.url.startsWith('data:')
        ? await readBoundedMediaResponse(
            await options.fetchImpl(media.url, { signal: options.signal }),
            maxBytes
          )
        : await downloadMedia(media.url, { maxBytes, signal: options.signal });
    await localMediaSafety.approve(
      artifact,
      media.kind === 'image' ? 'output-image' : 'output-video',
      options.signal
    );
    options.signal?.throwIfAborted();
    return {
      files: [
        buildAttachment(
          media,
          artifact.bytes,
          inferMediaExtension(media.kind, media.url, artifact.contentType),
          options.now ?? Date.now
        )
      ],
      uploaded: true
    };
  } catch (error) {
    options.signal?.throwIfAborted();
    const reason = error instanceof Error ? error.message : '';
    const content = [denied, unavailable].includes(reason) ? reason : failureMessage(media.kind);
    return {
      content,
      files: [],
      uploaded: false,
      failureReason:
        error instanceof ResponseSizeLimitError
          ? 'media exceeds size limit'
          : [denied, unavailable].includes(reason)
            ? reason
            : 'media download failed'
    };
  }
}
