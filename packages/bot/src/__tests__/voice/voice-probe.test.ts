import { expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { matchesTone, probeDirection, tone } from './voice-probe';

test('rejects silence, malformed frames and the reverse challenge', () => {
  for (const frame of [Buffer.alloc(3840), Buffer.alloc(3), tone(1300)]) {
    expect(matchesTone(frame, 750)).toBe(false);
  }
});

test('mock transport verifies decoded Opus and tears down on occupancy change', async () => {
  const stream = new PassThrough({ objectMode: true });
  const transport = {
    receiver: {
      subscribe: (id: string) => {
        expect(id).toBe('sender');
        return stream;
      }
    },
    setSpeaking: () => {},
    prepareAudioPacket: (packet: Buffer) => stream.write(packet),
    dispatchAudio: () => true
  };
  const run = (guard: () => void) =>
    probeDirection(transport as never, transport as never, 'sender', 750, guard);
  let checks = 0;
  await expect(
    run(() => {
      if (++checks === 2) throw new Error('occupied');
    })
  ).rejects.toThrow('occupied');
  expect(stream.destroyed).toBe(true);
  const fresh = new PassThrough({ objectMode: true });
  transport.receiver.subscribe = () => fresh;
  transport.prepareAudioPacket = packet => fresh.write(packet);
  expect(await run(() => {})).toBeGreaterThan(40);
  expect(fresh.destroyed).toBe(true);
});
