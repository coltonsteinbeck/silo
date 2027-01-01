import { describe, expect, mock, spyOn, test } from 'bun:test';
import { RealtimeSession } from '../../voice/realtime-session';
import { VoiceOutputGate } from '../../voice/output-gate';
import * as promptSafety from '../../security/prompt-safety';
import * as safetyDecision from '../../security/safety-decision';
import { addAbortSignal, PassThrough, Readable } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { OpusEncoder } from 'mediaplex';
import {
  AudioPlayerStatus,
  createAudioResource,
  StreamType,
  type AudioPlayer,
  type VoiceConnection
} from '@discordjs/voice';

function setup(approve = async () => true) {
  const delivered = mock(() => {});
  const session = new RealtimeSession('test', 'user', { onAudioResponse: delivered });
  const sent: any[] = [];
  const internal = session as any;
  internal.ws = {
    readyState: 1,
    send: (value: string) => sent.push(JSON.parse(value)),
    close: () => {}
  };
  internal.outputGate = new VoiceOutputGate(approve, delivered);
  const event = (value: unknown) => internal.handleMessage(Buffer.from(JSON.stringify(value)));
  internal.requestResponse();
  const token = sent[0].response.metadata.turn_id;
  return { session, internal, delivered, sent, event, token };
}

function pcmTone(rate: number, channels: number, durationMs: number, frequency: number): Buffer {
  const frames = (rate * durationMs) / 1000;
  const pcm = Buffer.alloc(frames * channels * 2);
  for (let frame = 0; frame < frames; frame++) {
    const sample = Math.round(9000 * Math.sin((2 * Math.PI * frequency * frame) / rate));
    for (let channel = 0; channel < channels; channel++) {
      pcm.writeInt16LE(sample, (frame * channels + channel) * 2);
    }
  }
  return pcm;
}

function peakPcm16(pcm: Buffer, channel = 0, channels = 1): number {
  let peak = 0;
  for (let offset = channel * 2; offset + 1 < pcm.length; offset += channels * 2) {
    peak = Math.max(peak, Math.abs(pcm.readInt16LE(offset)));
  }
  return peak;
}

test.each([true, false])(
  'joins inbound Discord Opus to guarded outbound Opus (approved value) [case %#]',
  async approved => {
    const signal = AbortSignal.timeout(3000);
    const provider = new EventEmitter();
    const receiverAudio = new PassThrough();
    const speaking = Object.assign(new EventEmitter(), { users: new Map() });
    const subscribeReceiver = mock((_userId: string) => receiverAudio);
    const subscribePlayer = mock((_player: AudioPlayer) => {});
    const onAudioResponse = mock((audio: Buffer) => provider.emit('approved.audio', audio));
    const session = new RealtimeSession('fixture-key', 'fixture-speaker', { onAudioResponse });
    const transport = session as unknown as {
      ws: { readyState: number; send: (value: string) => void; close: () => void };
      handleMessage: (value: Buffer) => void;
    };
    const sent: Array<{ type: string; audio?: string }> = [];
    transport.ws = {
      readyState: 1,
      send: value => {
        const frame = JSON.parse(value);
        sent.push(frame);
        provider.emit(frame.type, frame);
      },
      close: () => {}
    };
    const inputSafety = spyOn(promptSafety, 'evaluatePromptSafety').mockResolvedValue({
      allowed: true
    } as promptSafety.PromptSafetyResult);
    const approval = Promise.withResolvers<safetyDecision.SafetyDecision>();
    const outputSafety = spyOn(safetyDecision, 'evaluateSafetyDecision').mockImplementation(() => {
      provider.emit('output.review');
      return approval.promise;
    });
    const event = (value: unknown) => transport.handleMessage(Buffer.from(JSON.stringify(value)));

    try {
      session.attachConnection({
        receiver: { speaking, subscribe: subscribeReceiver },
        subscribe: subscribePlayer
      } as unknown as VoiceConnection);
      const player = subscribePlayer.mock.calls[0]![0];
      const play = spyOn(player, 'play');
      try {
        speaking.emit('start', 'fixture-speaker');
        expect(subscribeReceiver).toHaveBeenCalledTimes(1);
        const encoder = new OpusEncoder(48000, 2);
        receiverAudio.write(encoder.encode(pcmTone(48000, 2, 20, 440)));
        const append = sent.find(frame => frame.type === 'input_audio_buffer.append');
        const receivedPcm = Buffer.from(append?.audio ?? '', 'base64');
        expect(receivedPcm).toHaveLength(960);
        expect(peakPcm16(receivedPcm)).toBeGreaterThan(1000);

        const responseRequested = once(provider, 'response.create', { signal });
        event({ type: 'input_audio_buffer.speech_started', item_id: 'fixture-turn' });
        event({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'fixture-turn',
          transcript: 'Play a test note.'
        });
        const [request] = await responseRequested;
        expect(inputSafety).toHaveBeenCalledWith(
          'Play a test note.',
          expect.objectContaining({
            profile: 'strict_tool_input',
            source: 'voice_transcript'
          })
        );
        const id = 'fixture-answer';
        event({ type: 'response.created', response: { id, metadata: request.response.metadata } });
        const replyPcm = pcmTone(24000, 1, 60, 660);
        for (const delta of [replyPcm.subarray(0, 960), replyPcm.subarray(960)]) {
          event({
            type: 'response.output_audio.delta',
            response_id: id,
            delta: delta.toString('base64')
          });
        }
        expect(play).not.toHaveBeenCalled();

        const reviewing = once(provider, 'output.review', { signal });
        const finished = once(provider, approved ? 'approved.audio' : 'conversation.item.delete', {
          signal
        });
        event({
          type: 'response.done',
          response: {
            id,
            status: 'completed',
            output: [
              {
                id: 'fixture-output-item',
                type: 'message',
                content: [{ transcript: 'Here is the test note.' }]
              }
            ]
          }
        });
        await reviewing;
        expect(outputSafety).toHaveBeenCalledWith(
          'Here is the test note.',
          expect.objectContaining({
            stage: 'assistant_output',
            source: 'voice_output',
            failurePolicy: 'fail_closed'
          })
        );
        expect(play).not.toHaveBeenCalled();
        expect(onAudioResponse).not.toHaveBeenCalled();

        approval.resolve({
          action: approved ? 'allow' : 'block',
          stage: 'assistant_output',
          categories: [],
          scores: {},
          reasons: [],
          detectorSources: ['deterministic'],
          contextEligible: approved,
          failed: false,
          semanticRisk: false
        });
        const [outcome] = await finished;
        if (approved) {
          expect(outcome).toEqual(replyPcm);
          expect(play).toHaveBeenCalledTimes(1);
          const resource = play.mock.calls[0]![0];
          expect(resource.audioPlayer).toBe(player);
          const decoder = new OpusEncoder(48000, 2);
          const decoded: Buffer[] = [];
          for await (const packet of addAbortSignal(signal, resource.playStream)) {
            decoded.push(Buffer.from(decoder.decode(packet)));
          }
          expect(decoded.map(frame => frame.length)).toEqual([3840, 3840, 3840]);
          const audiblePcm = Buffer.concat(decoded);
          expect(peakPcm16(audiblePcm, 0, 2)).toBeGreaterThan(1000);
          expect(peakPcm16(audiblePcm, 1, 2)).toBeGreaterThan(1000);
        } else {
          expect(outcome).toMatchObject({ item_id: 'fixture-output-item' });
          expect(play).not.toHaveBeenCalled();
          expect(onAudioResponse).not.toHaveBeenCalled();
          expect(player.state.status).toBe(AudioPlayerStatus.Idle);
        }
      } finally {
        play.mockRestore();
      }
    } finally {
      await session.disconnect();
      receiverAudio.destroy();
      inputSafety.mockRestore();
      outputSafety.mockRestore();
    }
  }
);

test('long approved speech starts before encoding the tail and preserves every Opus packet', async () => {
  const { session, internal } = setup();
  internal.connection = {};
  const player: AudioPlayer = internal.audioPlayer;
  const signal = AbortSignal.timeout(3000);
  const pcm = pcmTone(24000, 1, 2010, 557);
  const expected = createAudioResource(Readable.from(internal.convertTo48kHzStereo(pcm)), {
    inputType: StreamType.Raw
  });
  try {
    const started = once(player, AudioPlayerStatus.Playing, { signal });
    internal.queueAudio(pcm);
    const [, state] = await started;
    const stream: Readable = state.resource.playStream;
    expect(stream.readableLength).toBeLessThan(100);
    const packets: Buffer[] = [];
    for await (const packet of addAbortSignal(signal, stream)) packets.push(packet);
    expect(packets).toHaveLength(100);
    let index = 0;
    for await (const packet of addAbortSignal(signal, expected.playStream)) {
      expect(packet.equals(packets[index++])).toBe(true);
    }
    expect(index).toBe(packets.length);
  } finally {
    expected.playStream.destroy();
    player.stop(true);
    await session.disconnect();
  }
});

test('disconnect releases paused speech without a subscriber to drain padding', async () => {
  const { session, internal } = setup();
  internal.connection = {};
  const player: AudioPlayer = internal.audioPlayer;
  try {
    const paused = once(player, AudioPlayerStatus.AutoPaused, {
      signal: AbortSignal.timeout(3000)
    });
    internal.queueAudio(Buffer.alloc(48000));
    internal.queueAudio(Buffer.alloc(48000));
    const [, state] = await paused;
    await session.disconnect();
    expect(player.state.status).toBe(AudioPlayerStatus.Idle);
    expect(state.resource.playStream.destroyed).toBe(true);
    expect(internal.audioQueue).toHaveLength(0);
  } finally {
    player.stop(true);
  }
});

describe('Realtime GA session', () => {
  test.each([
    [undefined, 'gpt-realtime-2.1'],
    ['  ', 'gpt-realtime-2.1'],
    ['gpt-realtime', 'gpt-realtime-2.1'],
    ['gpt-realtime-2025-08-28', 'gpt-realtime-2.1'],
    ['gpt-realtime-2', 'gpt-realtime-2.1'],
    ['gpt-realtime-2.1-mini', 'gpt-realtime-2.1-mini'],
    ['  custom-model+snapshot  ', 'custom-model+snapshot']
  ] as const)('selects the WebSocket model for configuration %s', (configured, expected) => {
    const previous = process.env.OPENAI_REALTIME_MODEL;
    try {
      if (configured === undefined) delete process.env.OPENAI_REALTIME_MODEL;
      else process.env.OPENAI_REALTIME_MODEL = configured;
      const session = new RealtimeSession('fixture', 'user') as any;
      expect(session.realtimeUrl()).toBe(
        `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(expected)}`
      );
    } finally {
      if (previous === undefined) delete process.env.OPENAI_REALTIME_MODEL;
      else process.env.OPENAI_REALTIME_MODEL = previous;
    }
  });

  test('traces the model confirmed in the Realtime session update', async () => {
    const { session, internal, event } = setup();
    const trace = spyOn(internal, 'traceStage').mockImplementation(() => {});
    try {
      event({ type: 'session.updated', session: {} });
      expect(trace).not.toHaveBeenCalled();
      event({ type: 'session.updated', session: { model: 'gpt-realtime-2.1' } });
      expect(trace).toHaveBeenCalledWith('session_ready', { model: 'gpt-realtime-2.1' });
    } finally {
      trace.mockRestore();
      await session.disconnect();
    }
  });

  test('starts a greeting while the session has no user turn', async () => {
    const session = new RealtimeSession('test', 'user');
    const sendText = mock();
    session.sendText = sendText;
    session.sendGreeting('Hello');
    expect(sendText).toHaveBeenCalledWith('Hello', true);
    await session.disconnect();
  });

  test('keeps the first answer when the command confirmation arrives later', async () => {
    const { session, internal, sent, event } = setup();
    internal.turnVersion = 0;
    session.sendAudio(Buffer.alloc(2));
    const messagesAfterAudio = sent.length;
    session.sendGreeting();
    expect(sent).toHaveLength(messagesAfterAudio);

    event({ type: 'input_audio_buffer.speech_started', item_id: 'first-utterance' });
    internal.requestResponse();
    const pendingToken = internal.pendingResponseToken;
    const messagesAfterResponse = sent.length;
    session.sendGreeting();
    expect(sent).toHaveLength(messagesAfterResponse);
    expect(internal.pendingResponseToken).toBe(pendingToken);
    await session.disconnect();
  });

  test('suppresses a greeting if user audio arrives during its safety check', async () => {
    const { session, internal, sent } = setup();
    internal.turnVersion = 0;
    const check =
      Promise.withResolvers<Awaited<ReturnType<typeof promptSafety.evaluatePromptSafety>>>();
    const safety = spyOn(promptSafety, 'evaluatePromptSafety').mockReturnValue(check.promise);
    try {
      session.sendGreeting();
      expect(safety).toHaveBeenCalledTimes(1);
      session.sendAudio(Buffer.alloc(2));
      const afterAudio = sent.length;
      check.resolve({ allowed: true } as Awaited<typeof check.promise>);
      await check.promise;
      expect(sent).toHaveLength(afterAudio);
    } finally {
      safety.mockRestore();
      await session.disconnect();
    }
  });

  test.each(['rejected', 'evaluation failed'])(
    'a startup greeting stays silent when safety is %s',
    async outcome => {
      const { session, internal, sent } = setup();
      const safety = spyOn(promptSafety, 'evaluatePromptSafety');
      if (outcome === 'rejected') {
        safety.mockResolvedValue({
          allowed: false,
          reasons: [],
          moderationCategories: []
        } as never);
      } else {
        safety.mockRejectedValue(new Error('temporary safety service error'));
      }
      try {
        const before = sent.length;
        await internal.sendTextGuarded('Hello', true);
        expect(sent.slice(before).some(message => message.type === 'response.create')).toBe(false);
        expect(
          sent.slice(before).some(message => message.type === 'conversation.item.create')
        ).toBe(false);
        await internal.sendTextGuarded('User request', false);
        expect(
          sent.slice(before).some(message => message.type === 'conversation.item.create')
        ).toBe(true);
      } finally {
        safety.mockRestore();
        await session.disconnect();
      }
    }
  );

  test('a failed greeting request clears its synthetic item before the next text turn', async () => {
    const { session, internal, sent } = setup();
    const safety = spyOn(promptSafety, 'evaluatePromptSafety').mockResolvedValue({
      allowed: true
    } as never);
    const sendFailure = new Error('WebSocket write failed');
    const socketSend = spyOn(internal.ws as { send: (value: string) => void }, 'send');
    socketSend.mockImplementation(value => {
      const message = JSON.parse(value);
      if (message.type === 'response.create') throw sendFailure;
      sent.push(message);
    });
    try {
      await expect(internal.sendTextGuarded('Hello', true)).rejects.toThrow(sendFailure.message);
      const greeting = sent.find(message => message.type === 'conversation.item.create');
      expect(greeting.item.id).toMatch(/^item_/);
      expect(sent).toContainEqual({ type: 'conversation.item.delete', item_id: greeting.item.id });
      expect(internal.pendingResponseToken).toBeNull();

      socketSend.mockRestore();
      const beforeText = sent.length;
      await internal.sendTextGuarded('User request', false);
      const text = sent
        .slice(beforeText)
        .find(message => message.type === 'conversation.item.create');
      expect(text.item).not.toHaveProperty('id');
    } finally {
      socketSend.mockRestore();
      safety.mockRestore();
      await session.disconnect();
    }
  });

  test('requester audio cancels a greeting awaiting output approval', async () => {
    const decision = Promise.withResolvers<boolean>();
    const approve = mock(() => decision.promise);
    const { session, internal, sent, event, delivered } = setup(approve);
    internal.requestResponse(true);
    const turnId = internal.pendingResponseToken;
    event({
      type: 'response.created',
      response: { id: 'greeting', metadata: { turn_id: turnId } }
    });
    event({
      type: 'response.output_audio.delta',
      response_id: 'greeting',
      delta: Buffer.alloc(2).toString('base64')
    });
    const finished = internal.finishVoiceResponse({
      id: 'greeting',
      status: 'completed',
      output: [{ id: 'greeting-item', type: 'message', content: [{ transcript: 'Hello' }] }]
    });
    expect(approve).toHaveBeenCalledTimes(1);
    session.sendAudio(Buffer.alloc(2));
    expect(sent.slice(-2).map(message => message.type)).toEqual([
      'response.cancel',
      'input_audio_buffer.append'
    ]);
    decision.resolve(true);
    await finished;
    expect(delivered).not.toHaveBeenCalled();
    await session.disconnect();
  });

  test('Discord silence leaves the greeting pending and real audio removes its prompt', async () => {
    const { session, internal, sent } = setup();
    const safety = spyOn(promptSafety, 'evaluatePromptSafety').mockResolvedValue({
      allowed: true
    } as never);
    try {
      await internal.sendTextGuarded('Startup fixture', true);
      const item = sent.find(message => message.type === 'conversation.item.create')?.item;
      expect(item?.id).toMatch(/^item_/);
      const stream = new PassThrough();
      internal.connection = { receiver: { subscribe: () => stream } };
      internal.startRecording();
      const afterRequest = sent.length;
      stream.write(Buffer.from([0xf8, 0xff, 0xfe]));
      expect(sent.slice(afterRequest).map(message => message.type)).toEqual([
        'input_audio_buffer.append'
      ]);
      expect(internal.sentUserAudio).toBe(false);

      const encoder = new OpusEncoder(48000, 2);
      const pcm = Buffer.alloc(3840);
      for (let offset = 0; offset < pcm.length; offset += 2)
        pcm.writeInt16LE(Math.round(8000 * Math.sin(offset / 20)), offset);
      stream.write(encoder.encode(pcm));
      expect(sent).toContainEqual({ type: 'conversation.item.delete', item_id: item.id });
      expect(internal.sentUserAudio).toBe(true);
      stream.destroy();
    } finally {
      safety.mockRestore();
      await session.disconnect();
    }
  });

  test.each([true, false])(
    'first user speech interrupts an approved greeting only while it plays (value) [case %#]',
    async playing => {
      const { session, internal, sent, event } = setup();
      internal.requestResponse(true);
      event({
        type: 'response.created',
        response: { id: 'approved-greeting', metadata: { turn_id: internal.pendingResponseToken } }
      });
      event({
        type: 'response.output_audio.delta',
        response_id: 'approved-greeting',
        delta: Buffer.alloc(2).toString('base64')
      });
      internal.isPlaying = true;
      await internal.finishVoiceResponse({
        id: 'approved-greeting',
        status: 'completed',
        output: [{ id: 'greeting-output', type: 'message', content: [{ transcript: 'Hello' }] }]
      });
      if (!playing) internal.audioPlayer.emit(AudioPlayerStatus.Idle);
      const before = sent.length;
      session.sendAudio(Buffer.alloc(2), false);
      expect(sent.slice(before).map(message => message.type)).toEqual([
        'input_audio_buffer.append'
      ]);
      session.sendAudio(Buffer.from([1, 0]));
      expect(sent.slice(before).some(message => message.type === 'response.cancel')).toBe(playing);
      await session.disconnect();
    }
  );

  test.each([false, true])(
    'preserves a greeting input only after audio starts (value) [case %#]',
    async played => {
      const { session, internal, sent, event } = setup();
      const stream = new PassThrough();
      const resource = createAudioResource(stream, { inputType: StreamType.Opus });
      internal.greetingInputItemId = 'greeting-input';
      internal.requestResponse(true);
      event({
        type: 'response.created',
        response: { id: 'greeting', metadata: { turn_id: internal.pendingResponseToken } }
      });
      event({
        type: 'response.output_audio.delta',
        response_id: 'greeting',
        delta: Buffer.alloc(2).toString('base64')
      });
      internal.audioPlayer.play(resource);
      internal.isPlaying = true;
      try {
        await internal.finishVoiceResponse({
          id: 'greeting',
          status: 'completed',
          output: [{ type: 'message', id: 'greeting-output', content: [{ transcript: 'Hello' }] }]
        });
        if (played) resource.playbackDuration = 20;
        session.sendAudio(Buffer.from([1, 0]));
        expect(
          sent.some(
            message =>
              message.type === 'conversation.item.delete' && message.item_id === 'greeting-input'
          )
        ).toBe(!played);
      } finally {
        stream.destroy();
        await session.disconnect();
      }
    }
  );

  test.each(['stale', 'empty'])('deletes %s unapproved input from provider history', async kind => {
    const { session, internal, sent, event } = setup();
    internal.latestInputItemId = 'current';
    const id = kind === 'stale' ? 'previous' : 'current';
    event({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: id,
      transcript: kind === 'empty' ? '' : 'old utterance'
    });
    expect(sent.at(-1)).toEqual({ type: 'conversation.item.delete', item_id: id });
    await session.disconnect();
  });

  test('delivers trailing silence when Discord ends a captured utterance', async () => {
    const { session, internal, sent } = setup();
    const stream = new PassThrough();
    internal.connection = { receiver: { subscribe: () => stream } };
    internal.startRecording();
    const encoder = new OpusEncoder(48000, 2);
    const pcm = Buffer.alloc(3840);
    for (let offset = 0; offset < pcm.length; offset += 2)
      pcm.writeInt16LE(Math.round(8000 * Math.sin(offset / 20)), offset);
    stream.write(encoder.encode(pcm));
    const ended = once(stream, 'end');
    stream.end();
    await ended;
    const chunks = sent
      .filter(message => message.type === 'input_audio_buffer.append')
      .map(message => Buffer.from(message.audio, 'base64'));
    expect(chunks[0]!.some((byte: number) => byte !== 0)).toBe(true);
    // Discord sends no packets during a pause. The provider still needs enough
    // PCM silence to finish its 500 ms VAD window without a second utterance.
    expect(chunks.at(-1)?.length).toBeGreaterThanOrEqual(24000 * 2 * 0.5);
    expect(chunks.at(-1)?.every((byte: number) => byte === 0)).toBe(true);
    expect(sent.some(message => message.type === 'input_audio_buffer.commit')).toBe(false);
    internal.connection = null;
    await session.disconnect();
  });

  test('subscribes when the user is already speaking at attachment', async () => {
    const { session, internal } = setup();
    const stream = new PassThrough();
    const speaking = Object.assign(new EventEmitter(), { users: new Map([['user', 1]]) });
    const subscribe = mock(() => stream);
    internal.connection = { receiver: { speaking, subscribe } };
    internal.startListening();
    expect(subscribe).toHaveBeenCalledTimes(1);
    await session.disconnect();
  });

  test('empty and interrupted captures cannot flush or disrupt the next utterance', async () => {
    const { session, internal, sent } = setup();
    const streams = [new PassThrough(), new PassThrough()];
    let index = 0;
    const speaking = Object.assign(new EventEmitter(), { users: new Map() });
    internal.connection = { receiver: { speaking, subscribe: () => streams[index++] } };
    internal.startRecording();
    const ended = once(streams[0]!, 'end');
    streams[0]!.end();
    await ended;
    internal.startRecording();
    streams[0]!.emit('close');
    expect(internal.currentAudioStream).toBe(streams[1]);
    await session.disconnect();
    streams[1]!.emit('end');
    expect(sent.some(message => message.type === 'input_audio_buffer.append')).toBe(false);
  });
  test('uses the GA audio shape with automatic response generation disabled', async () => {
    const { session, internal, sent } = setup();
    internal.configureSession();
    expect(sent.at(-1).session).toMatchObject({
      type: 'realtime',
      max_output_tokens: 1024,
      output_modalities: ['audio'],
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          turn_detection: { create_response: false }
        },
        output: { voice: 'alloy' }
      }
    });
    expect(sent.at(-1).session.modalities).toBeUndefined();
    expect(sent.at(-1).session.max_response_output_tokens).toBeUndefined();
    await session.disconnect();
  });
  test('binds audio to the requested response and approves before delivery', async () => {
    const { session, internal, event, delivered, token, sent } = setup();
    event({ type: 'response.created', response: { id: 'r', metadata: { turn_id: token } } });
    event({ type: 'response.output_audio.delta', response_id: 'stale', delta: 'AAAAAA==' });
    event({ type: 'response.output_audio.delta', response_id: 'r', delta: 'AAAAAA==' });
    expect(delivered).not.toHaveBeenCalled();
    const response = {
      id: 'r',
      status: 'completed',
      output: [{ id: 'item', type: 'message', content: [{ transcript: 'Hello' }] }]
    };
    await internal.finishVoiceResponse(response);
    await internal.finishVoiceResponse(response);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(sent.some(message => message.type === 'conversation.item.delete')).toBe(false);
    await session.disconnect();
  });
  test('rejects unsolicited responses and deletes rejected output from provider history', async () => {
    const { session, internal, event, delivered, token, sent } = setup(async () => false);
    event({ type: 'response.created', response: { id: 'unexpected', metadata: {} } });
    expect(sent.at(-1)).toMatchObject({ type: 'response.cancel', response_id: 'unexpected' });
    event({ type: 'response.created', response: { id: 'r', metadata: { turn_id: token } } });
    event({ type: 'response.output_audio.delta', response_id: 'r', delta: 'AAAAAA==' });
    await internal.finishVoiceResponse({
      id: 'r',
      status: 'completed',
      output: [{ id: 'blocked', type: 'message', content: [{ transcript: 'Rejected' }] }]
    });
    expect(delivered).not.toHaveBeenCalled();
    expect(sent.at(-1)).toEqual({ type: 'conversation.item.delete', item_id: 'blocked' });
    await session.disconnect();
  });
});
