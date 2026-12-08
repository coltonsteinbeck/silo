import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMediaReplyPayload } from '../../services/media-delivery';
import { OpenAIProvider } from '../../providers/openai';
import { XAIProvider } from '../../providers/xai';

const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const image = Buffer.from('89504e470d0a1a0a010203', 'hex');
const video = Buffer.from('000000146674797069736f6d0000000169736f6d', 'hex');
const uri = (bytes: Buffer, type = 'image/png') =>
  `data:${type};base64,${bytes.toString('base64')}`;
let directory = '';
let previous: string | undefined;
let server: ReturnType<typeof createServer>;
let respond: (req: IncomingMessage, bytes: Buffer) => Record<string, unknown>;
let seen: Array<{ path: string | undefined; purpose: string; bytes: Buffer }>;
beforeEach(async () => {
  previous = process.env.SILO_MEDIA_CLASSIFIER_SOCKET;
  directory = await mkdtemp(join(tmpdir(), 'sm-'));
  const socket = join(directory, 'c.sock');
  process.env.SILO_MEDIA_CLASSIFIER_SOCKET = socket;
  seen = [];
  respond = (req, bytes) => ({
    version: 1,
    purpose: req.headers['x-silo-purpose'],
    ready: true,
    verdict: 'allow',
    sha256: createHash('sha256').update(bytes).digest('hex')
  });
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    seen.push({ path: req.url, purpose: String(req.headers['x-silo-purpose']), bytes });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(respond(req, bytes)));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
});
afterEach(async () => {
  if (previous === undefined) delete process.env.SILO_MEDIA_CLASSIFIER_SOCKET;
  else process.env.SILO_MEDIA_CLASSIFIER_SOCKET = previous;
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  if (directory) await rmdir(directory);
});

for (const kind of ['image', 'video'] as const) {
  test(
    kind + ' upload requires an independent allow bound to the entire delivered buffer',
    async () => {
      const bytes = kind === 'image' ? image : video;
      const type = kind === 'image' ? 'image/png' : 'video/mp4';
      const media = {
        kind,
        url: 'https://example.invalid/media',
        moderationPassed: true,
        prompt: 'fixture'
      };
      const fetchImpl = mock(
        async () => new Response(bytes, { headers: { 'content-type': type } })
      ) as unknown as typeof fetch;
      const normal = respond;
      for (const state of ['deny', 'wrong-hash', 'wrong-purpose', 'oversized', 'allow']) {
        respond = (req, body) => ({
          ...normal(req, body),
          ...(state === 'deny' && { verdict: 'deny' }),
          ...(state === 'wrong-hash' && { sha256: 'a'.repeat(64) }),
          ...(state === 'wrong-purpose' && { purpose: 'input-image' }),
          ...(state === 'oversized' && { extra: 'x'.repeat(3000) })
        });
        const result = await buildMediaReplyPayload(media, { fetchImpl });
        expect(result.uploaded).toBe(state === 'allow');
        expect(result.files.length).toBe(state === 'allow' ? 1 : 0);
        if (result.uploaded) expect(result.files[0]!.attachment).toEqual(bytes);
      }
      expect(seen).toHaveLength(5);
      expect(
        seen.every(
          r => r.path === '/v1/classify' && r.purpose === 'output-' + kind && r.bytes.equals(bytes)
        )
      ).toBe(true);
    }
  );
}

test('missing or unready classifier stops provider setup and generation', async () => {
  const xai = new XAIProvider('fixture');
  const ai = new OpenAIProvider('fixture');
  const create = mock(async () => {
    throw new Error('provider should not be reached');
  });
  (ai as any).client = { images: { generate: create }, moderations: { create } };
  respond = req => ({ version: 1, purpose: req.headers['x-silo-purpose'], ready: false });
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(ai.generateImage('fixture')).rejects.toThrow('classifier unavailable');
    await expect(xai.prepareImage('fixture')).rejects.toThrow('classifier unavailable');
    await expect(xai.generateVideo('fixture')).rejects.toThrow('classifier unavailable');
    await expect(xai.analyzeImage(uri(image), 'fixture')).rejects.toThrow('classifier unavailable');
    delete process.env.SILO_MEDIA_CLASSIFIER_SOCKET;
  }
  expect(create).not.toHaveBeenCalled();
  expect(seen.map(entry => entry.purpose)).toEqual([
    'output-image',
    'output-image',
    'output-video',
    'input-image'
  ]);
});

test('screens xAI references before attempt, sends checked bytes and propagates vision cancellation', async () => {
  const xai = new XAIProvider('fixture');
  const create = mock(async (_body: any, _options: any) => ({
    choices: [{ message: { content: 'fixture' } }]
  }));
  (xai as any).client = { chat: { completions: { create } } };
  const controller = new AbortController();
  const dispatch = await xai.prepareImageAnalysis(uri(image), 'fixture', {
    signal: controller.signal
  });
  expect(create).not.toHaveBeenCalled();
  expect(seen.find(row => row.path === '/v1/classify')?.bytes).toEqual(image);
  await dispatch();
  expect(create.mock.calls[0]![0].messages[0].content[0].image_url.url).toBe(uri(image));
  expect(create.mock.calls[0]![1].maxRetries).toBe(0);
  controller.abort();
  expect(create.mock.calls[0]![1].signal.aborted).toBe(true);
  await expect(dispatch()).rejects.toThrow();
  expect(create).toHaveBeenCalledTimes(1);
  const normal = respond;
  respond = (req, bytes) => ({ ...normal(req, bytes), verdict: 'deny' });
  await expect(xai.prepareVideo('fixture', { referenceImages: [uri(image)] })).rejects.toThrow(
    'blocked'
  );
  await expect(xai.prepareImage('fixture', { referenceImages: [uri(image)] })).rejects.toThrow(
    'blocked'
  );
});

test('OpenAI vision accepts single-frame GIF and rejects multiple frames before paid dispatch', async () => {
  const ai = new OpenAIProvider('fixture');
  const create = mock(async (_body: any) => ({ choices: [{ message: { content: 'fixture' } }] }));
  const moderate = mock(async () => ({ results: [{ flagged: false }] }));
  (ai as any).client = { moderations: { create: moderate }, chat: { completions: { create } } };
  await ai.analyzeImage(uri(gif, 'image/gif'), 'fixture');
  expect(create.mock.calls[0]![0].messages[0].content[1].image_url.url).toBe(uri(gif, 'image/gif'));
  const animated = Buffer.concat([gif.subarray(0, -1), gif.subarray(gif.indexOf(0x2c))]);
  await expect(ai.analyzeImage(uri(animated, 'image/gif'), 'fixture')).rejects.toThrow(
    'Unsupported'
  );
  expect(moderate).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
});

test('cancelling classification withholds the buffer without an upload', async () => {
  const controller = new AbortController();
  const normal = respond;
  respond = (req, bytes) => {
    controller.abort(new Error('fixture shutdown'));
    return normal(req, bytes);
  };
  await expect(
    buildMediaReplyPayload(
      {
        kind: 'image',
        url: uri(image),
        prompt: 'fixture',
        moderationPassed: true
      },
      { signal: controller.signal }
    )
  ).rejects.toThrow('fixture shutdown');
  expect(seen).toHaveLength(1);
});

test('media kind and actual header must match before any classifier receives bytes', async () => {
  const media = {
    kind: 'video' as const,
    url: uri(image),
    prompt: 'fixture',
    moderationPassed: true
  };
  expect((await buildMediaReplyPayload(media)).files).toEqual([]);
  expect(seen).toEqual([]);
});

test.each(['image', 'video'] as const)(
  'declines %s dispatch if output capability drops during input classification',
  async kind => {
    const permit = respond;
    let outputReady = true;
    respond = (req, bytes) => {
      const response = permit(req, bytes);
      if (req.url === '/v1/classify') outputReady = false;
      if (req.headers['x-silo-purpose'] === 'output-' + kind) response.ready = outputReady;
      return response;
    };
    const provider = new XAIProvider('synthetic');
    const options = { referenceImages: [uri(image)] };
    const prepared =
      kind === 'image'
        ? provider.prepareImage('fixture', options)
        : provider.prepareVideo('fixture', options);
    await expect(prepared).rejects.toThrow('unavailable');
  }
);
