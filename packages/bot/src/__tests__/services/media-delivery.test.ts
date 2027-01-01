import { fixtureMediaSafety } from '../fixtures/local-media-safety';
import { describe, expect, mock, spyOn, test } from 'bun:test';
import * as mediaDownload from '../../services/media-download';
import {
  claimsImageDelivery,
  buildMediaReplyPayload,
  resolveDeliverableMediaResult
} from '../../services/media-delivery';

fixtureMediaSafety();

describe('media delivery', () => {
  test('distinguishes attachment claims from text about images', () => {
    expect(claimsImageDelivery('Image generated successfully')).toBe(true);
    expect(claimsImageDelivery('I generated an image for you')).toBe(true);
    expect(claimsImageDelivery('Your image is attached.')).toBe(true);
    const question = 'Did my image attach?';
    expect(claimsImageDelivery('Your image is attached.', question)).toBe(false);
    expect(claimsImageDelivery('Your image is attached.', 'Edit this image')).toBe(true);
    expect(claimsImageDelivery('I generated an image for you.', question)).toBe(true);
    expect(claimsImageDelivery('Your image is attached. I generated an image.', question)).toBe(
      true
    );
    expect(claimsImageDelivery('Here is your image!')).toBe(true);
    expect(claimsImageDelivery('I attached the photo.')).toBe(true);
    expect(claimsImageDelivery('Here is your image prompt: sunset')).toBe(false);
    expect(claimsImageDelivery('I generated an image description.')).toBe(false);
  });
  test('propagates cancellation from the guarded downloader', async () => {
    const controller = new AbortController();
    const download = spyOn(mediaDownload, 'downloadMedia').mockImplementation(async () => {
      controller.abort(new Error('cancelled download'));
      throw controller.signal.reason;
    });
    try {
      await expect(
        buildMediaReplyPayload(
          {
            kind: 'image',
            moderationPassed: true,
            url: 'https://cdn.example.com/image.png',
            prompt: 'a scene'
          },
          { signal: controller.signal }
        )
      ).rejects.toThrow('cancelled download');
    } finally {
      download.mockRestore();
    }
  });

  test.each([
    [200, 'image/png', '4', 'media exceeds size limit'],
    [200, 'image/png', null, 'media exceeds size limit'],
    [403, 'image/png', '4', 'media download failed'],
    [200, 'text/plain', '4', 'media download failed']
  ] as const)('classifies HTTPS response %d %s length %p', async (status, type, length, reason) => {
    const payload = await buildMediaReplyPayload(
      {
        kind: 'image',
        moderationPassed: true,
        url: 'https://example.com/image.png',
        prompt: 'scene'
      },
      {
        maxBytes: 3,
        fetchImpl: mock(
          async () =>
            new Response(new Uint8Array(4), {
              status,
              headers: { 'content-type': type, ...(length && { 'content-length': length }) }
            })
        ) as unknown as typeof fetch
      }
    );
    expect(payload.failureReason).toBe(reason);
    expect(payload.files).toEqual([]);
  });

  test('reports decoded oversize data separately from empty content', async () => {
    const payload = await buildMediaReplyPayload(
      {
        kind: 'image',
        moderationPassed: true,
        url: `data:image/png;base64,${Buffer.from('ab').toString('base64')}`,
        prompt: 'a scene'
      },
      { maxBytes: 1 }
    );
    expect(payload.failureReason).toBe('media exceeds size limit');
    expect(payload.uploaded).toBe(false);
  });

  test('fetches remote image URL server-side and returns an attachment without URL content', async () => {
    const fetchImpl = mock(async () => {
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: {
          'content-type': 'image/png',
          'content-length': '3'
        }
      });
    }) as unknown as typeof fetch;

    const payload = await buildMediaReplyPayload(
      {
        kind: 'image',
        moderationPassed: true,
        url: 'https://cdn.example.com/generated.png',
        prompt: 'draw a thing'
      },
      { fetchImpl, now: () => 123 }
    );

    expect(fetchImpl).toHaveBeenCalledWith('https://cdn.example.com/generated.png', {
      signal: undefined
    });
    expect(payload.uploaded).toBe(true);
    expect(payload.files).toHaveLength(1);
    expect(payload.content).toBeUndefined();
  });

  test('decodes data image URLs into an attachment without fetch', async () => {
    const fetchImpl = mock(async () => {
      throw new Error('fetch should not run for data images');
    }) as unknown as typeof fetch;

    const payload = await buildMediaReplyPayload(
      {
        kind: 'image',
        moderationPassed: true,
        url: `data:image/png;base64,${Buffer.from('png-data').toString('base64')}`,
        prompt: 'draw a thing'
      },
      { fetchImpl, now: () => 123 }
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(payload.uploaded).toBe(true);
    expect(payload.files).toHaveLength(1);
    expect(payload.content).toBeUndefined();
  });

  test('fetches remote video URL server-side and returns an attachment without URL content', async () => {
    const fetchImpl = mock(async () => {
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        headers: {
          'content-type': 'video/mp4',
          'content-length': '4'
        }
      });
    }) as unknown as typeof fetch;

    const payload = await buildMediaReplyPayload(
      {
        kind: 'video',
        moderationPassed: true,
        url: 'https://cdn.example.com/generated.mp4',
        prompt: 'animate a thing'
      },
      { fetchImpl, now: () => 123 }
    );

    expect(fetchImpl).toHaveBeenCalledWith('https://cdn.example.com/generated.mp4', {
      signal: undefined
    });
    expect(payload.uploaded).toBe(true);
    expect(payload.files).toHaveLength(1);
    expect(payload.content).toBeUndefined();
  });

  test('returns no-link failure when remote media is too large', async () => {
    const fetchImpl = mock(async () => {
      return new Response(new Uint8Array([1]), {
        headers: {
          'content-type': 'video/mp4',
          'content-length': '10'
        }
      });
    }) as unknown as typeof fetch;

    const payload = await buildMediaReplyPayload(
      {
        kind: 'video',
        moderationPassed: true,
        url: 'https://cdn.example.com/generated.mp4',
        prompt: 'animate a thing'
      },
      { fetchImpl, maxBytes: 4 }
    );

    expect(payload.uploaded).toBe(false);
    expect(payload.files).toHaveLength(0);
    expect(payload.content).toContain('Could not upload video inline');
    expect(payload.content).not.toContain('https://cdn.example.com/generated.mp4');
  });

  test('returns no-link failure when remote fetch fails', async () => {
    const fetchImpl = mock(async () => {
      return new Response('not found', {
        status: 404
      });
    }) as unknown as typeof fetch;

    const payload = await buildMediaReplyPayload(
      {
        kind: 'image',
        moderationPassed: true,
        url: 'https://cdn.example.com/generated.png',
        prompt: 'draw a thing'
      },
      { fetchImpl }
    );

    expect(payload.uploaded).toBe(false);
    expect(payload.files).toHaveLength(0);
    expect(payload.content).toContain('Could not upload image inline');
    expect(payload.content).not.toContain('https://cdn.example.com/generated.png');
  });

  test('reports categorical fetch failures without serializing a media URL', async () => {
    const secretUrl = 'https://example.org/image?signature=private-fixture';
    const fetchImpl = mock(async () => {
      throw new Error('error downloading ' + secretUrl);
    }) as unknown as typeof fetch;
    const failure = await buildMediaReplyPayload(
      { kind: 'image', url: secretUrl, moderationPassed: true, prompt: 'scene' },
      { fetchImpl }
    );
    expect(failure.failureReason).toBe('media download failed');
    expect(JSON.stringify(failure)).not.toContain('private-fixture');
  });
  test('suppresses media delivery when assistant output was blocked', () => {
    const media = {
      kind: 'image' as const,
      moderationPassed: true,
      url: 'https://cdn.example.com/generated.png',
      prompt: 'draw a thing'
    };

    expect(resolveDeliverableMediaResult(media, true)).toBeNull();
    expect(resolveDeliverableMediaResult(media, false)).toBe(media);
  });
});

for (const kind of ['image', 'video'] as const) {
  test.each([false, undefined])(
    `${kind} rejects non-affirmative moderation %p`,
    async moderationPassed => {
      const media = {
        kind,
        url: 'https://cdn.example.com/rejected',
        prompt: 'scene',
        moderationPassed
      };
      const fetchImpl = mock(async () => new Response(new Uint8Array([1])));
      expect(resolveDeliverableMediaResult(media, false)).toBeNull();
      const payload = await buildMediaReplyPayload(media, {
        fetchImpl: fetchImpl as unknown as typeof fetch
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(payload.uploaded).toBe(false);
      expect(payload.files).toEqual([]);
      expect(payload.content).not.toContain(media.url);
    }
  );
}
