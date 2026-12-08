import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { isAbsolute } from 'node:path';
import { downloadMedia } from './media-download';

export type MediaPurpose = 'input-image' | 'output-image' | 'output-video';
type Media = { bytes: Buffer; contentType: string };
const sizeLimits = { 'input-image': 20 << 20, 'output-image': 24 << 20, 'output-video': 24 << 20 };
export const unavailable = 'Local media safety classifier unavailable.';
export const denied = 'Media blocked by safety checks.';

// GIF data sub-blocks contain arbitrary bytes. Walk block lengths rather than
// searching compressed image data for descriptors.
function staticGif(bytes: Buffer): boolean {
  if (bytes.length < 14 || !['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6)))
    return false;
  const paletteSize = (packed: number) => (packed & 128 ? 3 * (2 << (packed & 7)) : 0);
  let offset = 13 + paletteSize(bytes[10]!);
  let frames = 0;
  while (offset < bytes.length) {
    const type = bytes[offset++];
    if (type === 0x3b) return frames === 1 && offset === bytes.length;
    if (type === 0x2c) {
      if (++frames > 1 || offset + 10 > bytes.length) return false;
      offset += 10 + paletteSize(bytes[offset + 8]!);
    } else if (type === 0x21) {
      if (bytes[offset++] === 1) return false; // Plain text can render another graphic.
    } else return false;
    let size: number;
    do {
      if (offset >= bytes.length) return false;
      size = bytes[offset++]!;
      offset += size;
    } while (size);
  }
  return false;
}

export function supportedMedia(media: Media, purpose: MediaPurpose): boolean {
  const { bytes, contentType } = media;
  if (!bytes.length || bytes.length > sizeLimits[purpose]) return false;
  if (purpose === 'output-video') {
    if (contentType === 'video/webm') return bytes.subarray(0, 4).toString('hex') === '1a45dfa3';
    return (
      ['video/mp4', 'video/quicktime'].includes(contentType) &&
      bytes.toString('latin1', 4, 8) === 'ftyp'
    );
  }
  switch (contentType) {
    case 'image/png':
      return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    case 'image/jpeg':
      return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'image/webp':
      return (
        bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
      );
    case 'image/gif':
      return staticGif(bytes);
    default:
      return false;
  }
}

async function query(purpose: MediaPurpose, signal?: AbortSignal, media?: Media) {
  signal?.throwIfAborted();
  const socketPath = process.env.SILO_MEDIA_CLASSIFIER_SOCKET;
  if (!socketPath || !isAbsolute(socketPath) || socketPath.includes('\0'))
    throw new Error(unavailable);
  const bounded = AbortSignal.any([
    AbortSignal.timeout(media ? 30_000 : 2_000),
    ...(signal ? [signal] : [])
  ]);
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path: media ? '/v1/classify' : '/v1/health',
          method: media ? 'POST' : 'GET',
          signal: bounded,
          agent: false,
          maxHeaderSize: 4096,
          headers: {
            'x-silo-purpose': purpose,
            ...(media && {
              'content-type': media.contentType,
              'content-length': media.bytes.length
            })
          }
        },
        res => {
          if (
            res.statusCode !== 200 ||
            res.headers['content-type']?.split(';')[0] !== 'application/json'
          ) {
            req.destroy();
            reject(new Error(unavailable));
            return;
          }
          let length = 0;
          const chunks: Buffer[] = [];
          res.on('error', reject);
          res.on('aborted', () => reject(new Error(unavailable)));
          res.on('data', (chunk: Buffer) => {
            length += chunk.length;
            if (length > 2048) {
              req.destroy();
              reject(new Error(unavailable));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (body?.version !== 1 || body.purpose !== purpose) throw new Error(unavailable);
              resolve(body);
            } catch {
              reject(new Error(unavailable));
            }
          });
        }
      );
      req.on('error', reject);
      req.end(media?.bytes);
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error(unavailable);
  }
}

export const localMediaSafety = {
  async ready(purpose: MediaPurpose, signal?: AbortSignal) {
    if ((await query(purpose, signal)).ready !== true) throw new Error(unavailable);
  },
  async approve(media: Media, purpose: MediaPurpose, signal?: AbortSignal) {
    if (!supportedMedia(media, purpose)) throw new Error('Unsupported media bytes or size.');
    const digest = createHash('sha256').update(media.bytes).digest('hex');
    const result = await query(purpose, signal, media);
    if (
      result.ready !== true ||
      result.sha256 !== digest ||
      (result.verdict !== 'allow' && result.verdict !== 'deny')
    )
      throw new Error(unavailable);
    if (result.verdict !== 'allow') throw new Error(denied);
  }
};

export async function downloadInputImage(url: string, maxBytes: number, signal?: AbortSignal) {
  try {
    return await downloadMedia(url, { maxBytes, signal });
  } catch {
    signal?.throwIfAborted();
    throw new Error('Unable to safely fetch the reference image.');
  }
}

export async function prepareXaiImageInputs(references: string[], signal?: AbortSignal) {
  if (!references.length) return [];
  if (references.length > 5) throw new Error('Too many reference images.');
  await localMediaSafety.ready('input-image', signal);
  const approved: string[] = [];
  let remaining = sizeLimits['input-image'];
  for (const reference of references) {
    const media = await downloadInputImage(reference, remaining, signal);
    remaining -= media.bytes.length;
    // xAI generation, edits and vision accept PNG, JPEG and WebP inputs.
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(media.contentType))
      throw new Error('Unsupported xAI reference image type.');
    await localMediaSafety.approve(media, 'input-image', signal);
    approved.push(`data:${media.contentType};base64,${media.bytes.toString('base64')}`);
  }
  return approved;
}
