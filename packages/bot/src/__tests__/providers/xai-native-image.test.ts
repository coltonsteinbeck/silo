import { fixtureMediaSafety } from '../fixtures/local-media-safety';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Client, status, type Metadata, type CallOptions, type ServiceError } from '@grpc/grpc-js';
import { parse } from 'protobufjs';
import { XAIProvider } from '../../providers/xai';

const fixture = parse(
  `syntax="proto3";
message Ref { string image_url=1; int32 detail=2; }
message Request { string prompt=1; string model=2; optional int32 n=3; Ref image=5; int32 format=11; optional int32 aspect_ratio=14; optional int32 resolution=15; repeated Ref images=17; }
message Image { string url=3; optional bool respect_moderation=4; }
message Response { repeated Image images=1; string model=2; }`,
  { keepCase: true }
).root;
const requestType = fixture.lookupType('Request');
const responseType = fixture.lookupType('Response');
type Unary = (
  path: string,
  serialize: (value: object) => Buffer,
  deserialize: (bytes: Buffer) => object,
  request: object,
  meta: Metadata,
  options: CallOptions,
  done: (err: Partial<ServiceError> | null, response?: object) => void
) => { cancel: () => void };

fixtureMediaSafety();

describe('xAI native image RPC', () => {
  let rpc: ReturnType<typeof spyOn<Client, 'makeUnaryRequest'>>;
  let cancel: ReturnType<typeof mock>;
  let fetcher: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
  let received: Record<string, unknown>;
  let response: object;
  let error: Partial<ServiceError> | null;
  let pending: boolean;
  beforeEach(() => {
    response = {
      model: 'provider-snapshot',
      images: [{ url: 'https://cdn.example/image.png', respect_moderation: true }]
    };
    error = null;
    pending = false;
    fetcher = spyOn(globalThis, 'fetch').mockImplementation((async () =>
      Response.json({
        data: [{ url: 'https://cdn.example/unverified' }]
      })) as unknown as typeof fetch);
    const invoke: Unary = function (path, serialize, deserialize, request, meta, options, done) {
      expect(path).toBe('/xai_api.Image/GenerateImage');
      expect(meta.get('authorization')).toEqual(['Bearer synthetic']);
      expect(Number(options.deadline)).toBeGreaterThan(Date.now() + 175_000);
      expect(Number(options.deadline)).toBeLessThanOrEqual(Date.now() + 180_000);
      received = requestType.toObject(requestType.decode(serialize(request)));
      cancel = mock(() =>
        queueMicrotask(() => done({ code: status.CANCELLED, details: 'cancelled' }))
      );
      if (!pending)
        queueMicrotask(() =>
          done(error, deserialize(Buffer.from(responseType.encode(response).finish())))
        );
      return { cancel };
    };
    rpc = spyOn(Client.prototype, 'makeUnaryRequest').mockImplementation(
      invoke as typeof Client.prototype.makeUnaryRequest
    );
  });
  afterEach(() => {
    rpc.mockRestore();
    fetcher.mockRestore();
  });

  test.each([0, 1, 2, 5])(
    'native generate or edit preserves %i references, options, reported model and verdict',
    async count => {
      const references = Array.from(
        { length: count },
        (_, n) => `data:image/png;base64,${Buffer.from([n]).toString('base64')}`
      );
      const result = await new XAIProvider('synthetic').generateImage('fixture', {
        model: 'configured-model',
        referenceImages: references,
        aspectRatio: '16:9',
        resolution: '2K'
      });
      expect(result).toEqual({
        url: 'https://cdn.example/image.png',
        model: 'provider-snapshot',
        moderationPassed: true
      });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(fetcher).not.toHaveBeenCalled();
      const refs = references.map(image_url => ({ image_url, detail: 1 }));
      expect(received).toEqual({
        model: 'configured-model',
        prompt: 'fixture',
        n: 1,
        format: 2,
        aspect_ratio: 5,
        resolution: 2,
        ...(count === 1 ? { image: refs[0] } : count > 1 ? { images: refs } : {})
      });
    }
  );

  test.each([
    { reason: 'empty result', images: [] },
    { reason: 'missing verdict', images: [{ url: 'https://cdn.example/placeholder' }] },
    {
      reason: 'negative verdict',
      images: [{ url: 'https://cdn.example/placeholder', respect_moderation: false }]
    },
    { reason: 'missing URL', images: [{ respect_moderation: true }] },
    {
      reason: 'second entry only approved',
      images: [
        { url: 'https://cdn.example/a' },
        { url: 'https://cdn.example/b', respect_moderation: true }
      ]
    }
  ])('withholds the URL for $reason', async ({ images }) => {
    response = { images };
    await expect(new XAIProvider('synthetic').generateImage('fixture')).rejects.toThrow();
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  test('uses the configured model when the response omits the snapshot', async () => {
    response = { images: [{ url: 'https://cdn.example/allowed', respect_moderation: true }] };
    const result = await new XAIProvider('synthetic', undefined, 'configured-image').generateImage(
      'fixture'
    );
    expect(received.model).toBe('configured-image');
    expect(result.model).toBe('configured-image');
  });
  test('redacts invalid credentials before gRPC metadata validation', async () => {
    await expect(new XAIProvider('private fixture\n').generateImage('fixture')).rejects.toThrow(
      /^Invalid xAI API key format$/
    );
    expect(rpc).not.toHaveBeenCalled();
  });
  test('bounds request size and reference count before an RPC', async () => {
    const provider = new XAIProvider('synthetic');
    await expect(provider.prepareImage('x'.repeat(21 * 1024 * 1024))).rejects.toThrow('size limit');
    await expect(
      provider.generateImage('x', { referenceImages: Array(6).fill('ref') })
    ).rejects.toThrow('Too many');
    expect(rpc).not.toHaveBeenCalled();
  });
  test('cancels in-flight provider work and skips pre-aborted work', async () => {
    pending = true;
    const control = new AbortController();
    const provider = new XAIProvider('synthetic');
    const dispatch = await provider.prepareImage('fixture', { signal: control.signal });
    expect(rpc).not.toHaveBeenCalled();
    const request = dispatch();
    control.abort(new Error('source deleted'));
    await expect(request).rejects.toThrow('source deleted');
    await expect(provider.generateImage('fixture', { signal: control.signal })).rejects.toThrow(
      'source deleted'
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  test.each([
    [status.UNAVAILABLE, 503, false],
    [status.INVALID_ARGUMENT, 400, true]
  ] as const)(
    'maps gRPC failure %i without retry or misclassifying rejected usage',
    async (code, http, moderated) => {
      error = { code, details: moderated ? 'content moderation' : 'upstream unreachable' };
      const request = new XAIProvider('synthetic').generateImage('fixture');
      await expect(request).rejects.toMatchObject(
        moderated ? { status: http, refused: true } : { status: http }
      );
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(fetcher).not.toHaveBeenCalled();
    }
  );
});
