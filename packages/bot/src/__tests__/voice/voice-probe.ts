import { OpusEncoder } from '@discordjs/opus';
import type { VoiceConnection } from '@discordjs/voice';
import { setTimeout as delay } from 'node:timers/promises';

// A different 20 ms tone per direction. Measure only the pinned sender, never mix the room.
export function tone(hz: number): Buffer {
  const pcm = Buffer.alloc(3840);
  for (let i = 0; i < 960; i++) {
    const sample = Math.round(6000 * Math.sin((2 * Math.PI * hz * i) / 48000));
    pcm.writeInt16LE(sample, i * 4);
    pcm.writeInt16LE(sample, i * 4 + 2);
  }
  return pcm;
}

export function matchesTone(pcm: Buffer, hz: number): boolean {
  if (pcm.length !== 3840) return false;
  let energy = 0,
    real = 0,
    imaginary = 0;
  for (let i = 0; i < 960; i++) {
    const sample = pcm.readInt16LE(i * 4);
    const phase = (2 * Math.PI * hz * i) / 48000;
    energy += sample * sample;
    real += sample * Math.cos(phase);
    imaginary += sample * Math.sin(phase);
  }
  return energy > 960 * 1000 ** 2 && 2 * (real ** 2 + imaginary ** 2) > 0.8 * energy * 960;
}

export async function probeDirection(
  sender: VoiceConnection,
  receiver: VoiceConnection,
  senderId: string,
  hz: number,
  guard: () => void
): Promise<number> {
  guard();
  const encoder = new OpusEncoder(48000, 2);
  const decoder = new OpusEncoder(48000, 2);
  const reference = tone(hz);
  let matched = 0;
  let failed = false;
  const stream = receiver.receiver.subscribe(senderId);
  stream.on('error', () => {
    failed = true;
  });
  stream.on('data', (packet: Buffer) => {
    try {
      guard();
      if (matchesTone(decoder.decode(packet), hz)) matched++;
    } catch {
      failed = true;
    }
  });
  try {
    sender.setSpeaking(true);
    for (let i = 0; i < 50; i++) {
      guard();
      if (
        failed ||
        !sender.prepareAudioPacket(encoder.encode(reference)) ||
        !sender.dispatchAudio()
      ) {
        throw new Error('Voice transport failed');
      }
      await delay(20);
    }
    await delay(250);
    guard();
    if (failed || matched < 20) throw new Error('Insufficient reference audio received');
    return matched;
  } finally {
    stream.destroy();
    sender.setSpeaking(false);
  }
}
