// Offline only. Run with bun --no-env-file scripts/benchmark-voice-playback.ts
import { RealtimeSession } from '../packages/bot/src/voice/realtime-session';

async function measure(seconds: number) {
  const pcm = Buffer.alloc(48000 * seconds);
  for (let i = 0; i < pcm.length; i += 960) pcm.writeInt16LE(3200, i + 30);
  const session = new RealtimeSession('fixture', 'fixture');
  // Exercise the actual encoder and player clock after the approval gate.
  const internal = session as any;
  internal.traceStage = () => {};
  const player = internal.audioPlayer;
  const firstDispatch = Promise.withResolvers<number>();
  let preparedMs: number | undefined;
  let queued = 0;
  internal.connection = {
    state: { status: 'ready' },
    setSpeaking() {},
    prepareAudioPacket() {
      preparedMs ??= performance.now() - start;
    },
    dispatchAudio() {
      if (preparedMs !== undefined) firstDispatch.resolve(performance.now() - start);
    }
  };
  player.subscribe(internal.connection);
  player.once('playing', () => {
    queued = player.state.resource.playStream.readableLength;
  });
  const timeout = setTimeout(() => firstDispatch.reject(new Error('No packet')), 3000);
  const start = performance.now();
  try {
    internal.queueAudio(pcm);
    const dispatchMs = await firstDispatch.promise;
    return { seconds, queued, preparedMs, dispatchMs };
  } finally {
    clearTimeout(timeout);
    player.stop(true);
    await session.disconnect();
    await Bun.sleep(30);
  }
}

await measure(1);
for (const seconds of [1, 3, 8, 15]) {
  for (let trial = 0; trial < 7; trial++) {
    console.log(JSON.stringify(await measure(seconds)));
  }
}
