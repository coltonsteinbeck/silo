import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { AudioPlayerStatus, VoiceConnectionStatus } from '@discordjs/voice';
import { describe, expect, mock, test } from 'bun:test';
import { ChannelType } from 'discord.js';
import { RadioCommand } from '../../commands/radio';
import { GuildVoiceCoordinator } from '../../voice/guild-voice-coordinator';
import { RadioManager } from '../../voice/radio/manager';
import type {
  PreparedRadioPlayback,
  RadioSourceResolution,
  RadioTrack
} from '../../voice/radio/types';
import { RadioError } from '../../voice/radio/types';

const track = (title: string): RadioTrack => ({
  url: `https://www.youtube.com/watch?v=${title.padEnd(11, 'x').slice(0, 11)}`,
  title,
  channel: 'Channel',
  duration: '1:00',
  thumbnail: null,
  isSpotifyTrack: false
});

const resolution = (...tracks: RadioTrack[]): RadioSourceResolution => ({
  kind: tracks.length > 1 ? 'youtube-playlist' : 'youtube-video',
  displayName: tracks.length > 1 ? 'Playlist' : (tracks[0]?.title ?? 'Track'),
  tracks
});

function createHarness({
  sourceResults = new Map([['first', resolution(track('first'))]]),
  prepareError
}: {
  sourceResults?: Map<string, RadioSourceResolution>;
  prepareError?: Error;
} = {}) {
  const coordinator = new GuildVoiceCoordinator();
  const prepared: PreparedRadioPlayback[] = [];
  const processes: Array<{ kill: ReturnType<typeof mock> }> = [];
  const source = {
    classify: mock((link: string) =>
      link.startsWith('spotify-collection') ? 'spotify-collection' : 'youtube'
    ),
    resolve: mock(async (link: string) => {
      const value = sourceResults.get(link);
      if (!value) throw new Error('missing fixture');
      return value;
    }),
    preparePlayback: mock(
      async (_url: string, _options?: { signal?: AbortSignal; isLive?: boolean }) => {
        if (prepareError) throw prepareError;
        const stream = new PassThrough();
        const process = { kill: mock(() => true) };
        processes.push(process);
        const playback = {
          stream,
          type: 0,
          process,
          source: 'yt-dlp',
          detachCancellation: mock(() => {})
        } as unknown as PreparedRadioPlayback;
        prepared.push(playback);
        return playback;
      }
    ),
    createAudioResource: mock((playback: PreparedRadioPlayback) => ({
      playStream: playback.stream
    })),
    disposePlayback: mock((playback: PreparedRadioPlayback | null) => {
      if (!playback) return;
      playback.detachCancellation();
      playback.process.kill('SIGKILL');
      playback.stream.destroy();
    })
  };

  const player = Object.assign(new EventEmitter(), {
    state: { status: AudioPlayerStatus.Idle },
    play: mock(function (this: { state: { status: string } }) {
      this.state = { status: AudioPlayerStatus.Playing };
    }),
    pause: mock(function (this: { state: { status: string } }) {
      this.state = { status: AudioPlayerStatus.Paused };
      return true;
    }),
    unpause: mock(function (this: { state: { status: string } }) {
      this.state = { status: AudioPlayerStatus.Playing };
      return true;
    }),
    stop: mock(function (this: { state: { status: string } }) {
      this.state = { status: AudioPlayerStatus.Idle };
      return true;
    })
  });
  const connection = Object.assign(new EventEmitter(), {
    joinConfig: { channelId: 'voice' },
    state: { status: VoiceConnectionStatus.Ready },
    subscribe: mock(() => ({})),
    destroy: mock(function (this: { state: { status: string } }) {
      this.state = { status: VoiceConnectionStatus.Destroyed };
    })
  });
  const runtime = {
    createPlayer: mock(() => player),
    joinVoice: mock(() => connection),
    waitForState: mock(async (_target: unknown, _status: string) => undefined)
  };
  const manager = new RadioManager({
    source: source as never,
    coordinator,
    runtime: runtime as never
  });

  let humans = true;
  const channel = {
    id: 'voice',
    name: 'Music',
    guild: {
      id: 'guild',
      voiceAdapterCreator: {},
      members: { cache: new Map<string, { isCommunicationDisabled: () => boolean }>() }
    },
    permissionsFor: mock(() => ({ has: (): boolean => true })),
    members: {
      some: (predicate: (member: { user: { bot: boolean } }) => boolean) =>
        humans && predicate({ user: { bot: false } })
    }
  };
  const message = {
    id: 'player-message',
    interactionMetadata: { id: 'command-interaction' },
    edit: mock(async () => message),
    channel: { isSendable: () => false }
  };
  const makeInteraction = (id = 'command-interaction') => {
    const interaction = {
      id,
      guildId: 'guild',
      deferReply: mock(async () => undefined),
      editReply: mock(async () => message),
      deleteReply: mock(async () => undefined),
      reply: mock(async () => undefined)
    };
    return interaction;
  };
  const makeButton = (customId: string, messageId = message.id) => ({
    customId,
    guildId: 'guild',
    user: { id: 'listener' },
    message: { ...message, id: messageId },
    reply: mock(async () => undefined),
    deferUpdate: mock(async () => undefined),
    editReply: mock(async () => undefined),
    followUp: mock(async () => undefined)
  });

  return {
    channel,
    connection,
    coordinator,
    makeButton,
    makeInteraction,
    manager,
    message,
    player,
    prepared,
    processes,
    runtime,
    setHumans(value: boolean) {
      humans = value;
    },
    source
  };
}

describe('RadioManager', () => {
  test('/radio rejects an empty room and recovers across speech and radio handoffs', async () => {
    const h = createHarness();
    const command = new RadioCommand(h.manager);
    const channel = { ...h.channel, type: ChannelType.GuildVoice };
    const play = () =>
      command.execute({
        ...h.makeInteraction(),
        options: { getString: () => 'first', getChannel: () => channel },
        guild: { channels: { fetch: async () => channel } },
        user: { id: 'listener' }
      } as never);
    const active = () => h.coordinator.getActiveActivity('guild')?.type;
    h.setHumans(false);
    await play();
    expect(h.runtime.joinVoice).not.toHaveBeenCalled();
    expect(active()).toBeUndefined();

    h.setHumans(true);
    for (let cycle = 0; cycle < 2; cycle++) {
      h.connection.state.status = VoiceConnectionStatus.Ready;
      await play();
      expect(active()).toBe('radio');
      expect(h.coordinator.reserveExclusive('guild', 'speech', 'voice').acquired).toBe(false);
      await command.handleButtonInteraction(h.makeButton('radio:stop') as never);
      expect(active()).toBeUndefined();
      expect(h.connection.destroy).toHaveBeenCalledTimes(cycle + 1);

      const speech = h.coordinator.reserveExclusive('guild', 'speech', 'voice');
      if (!speech.acquired) throw new Error('speech reservation failed');
      expect(h.coordinator.commit('guild', speech.token, {})).toBe(true);
      await play();
      expect(active()).toBe('speech');
      expect(h.coordinator.release('guild', speech.token)).toBe(true);
    }
    expect(h.runtime.joinVoice).toHaveBeenCalledTimes(2);
    expect(active()).toBeUndefined();
  });

  test('rejects a command in another room and controls from an unauthorized listener', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    const otherRoom = { ...harness.channel, id: 'other-room' };
    const append = harness.makeInteraction('other-command');
    await harness.manager.play(append as never, 'first', otherRoom as never);
    expect(harness.manager.getQueue('guild')?.songs).toHaveLength(1);

    harness.channel.permissionsFor.mockReturnValue({ has: () => false });
    const stop = harness.makeButton('radio:stop');
    await harness.manager.handleButtonInteraction(stop as never);
    expect(stop.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('active voice channel') })
    );
    expect(harness.manager.getQueue('guild')).toBeDefined();
    await harness.manager.stopAll();
  });

  test('a listener who loses access during defer cannot stop the queue', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    const button = harness.makeButton('radio:stop');
    button.deferUpdate.mockImplementation(async () => {
      harness.channel.permissionsFor.mockReturnValue({ has: () => false });
    });
    await harness.manager.handleButtonInteraction(button as never);
    expect(button.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('active voice channel') })
    );
    expect(harness.manager.getQueue('guild')?.stopRequested).toBeFalse();
    await harness.manager.stopAll();
  });

  test('a move invalidates controls from the original voice channel', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    const button = harness.makeButton('radio:pause');
    button.deferUpdate.mockImplementation(async () => {
      harness.connection.joinConfig.channelId = 'other-room';
    });

    await harness.manager.handleButtonInteraction(button as never);

    expect(button.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('active voice channel') })
    );
    expect(harness.player.pause).not.toHaveBeenCalled();
    await harness.manager.stopAll();
  });

  test.each([VoiceConnectionStatus.Ready, AudioPlayerStatus.Playing])(
    'releases a pending startup when the bot moves before %s',
    async startupState => {
      const harness = createHarness();
      harness.runtime.waitForState.mockImplementation(async (_target, status) => {
        if (status === startupState) harness.connection.joinConfig.channelId = 'other-room';
      });

      await harness.manager.play(
        harness.makeInteraction() as never,
        'first',
        harness.channel as never
      );

      expect(harness.manager.getQueue('guild')).toBeNull();
      expect(harness.coordinator.getActiveActivity('guild')).toBeNull();
      expect(harness.connection.destroy).toHaveBeenCalledTimes(1);
      expect(harness.prepared[0]?.stream.destroyed).toBe(true);
      if (startupState === VoiceConnectionStatus.Ready) {
        expect(harness.connection.subscribe).not.toHaveBeenCalled();
      }
    }
  );

  test('releases startup if the current channel differs from the ready transport', async () => {
    const harness = createHarness();
    harness.runtime.waitForState.mockImplementation(async (_target, status) => {
      if (status === AudioPlayerStatus.Playing) {
        Object.assign(harness.connection.state, {
          networking: { state: { connectionOptions: { channelId: 'other-room' } } }
        });
      }
    });

    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );

    expect(harness.connection.joinConfig.channelId).toBe('voice');
    expect(harness.manager.getQueue('guild')).toBeNull();
    expect(harness.coordinator.getActiveActivity('guild')).toBeNull();
    expect(harness.connection.destroy).toHaveBeenCalledTimes(1);
  });

  test('skip advances even when repeat-one is selected', async () => {
    const harness = createHarness({
      sourceResults: new Map([['playlist', resolution(track('first'), track('second'))]])
    });
    await harness.manager.play(
      harness.makeInteraction() as never,
      'playlist',
      harness.channel as never
    );
    const queue = harness.manager.getQueue('guild')!;
    queue.repeatMode = 1;
    await harness.manager.handleButtonInteraction(harness.makeButton('radio:skip') as never);
    await (harness.manager as any).handleTrackEnd(queue);
    expect(queue.currentIndex).toBe(1);
    await harness.manager.stopAll();
  });

  test('replays an idle event received while the previous advance refreshes its message', async () => {
    const harness = createHarness({
      sourceResults: new Map([
        ['playlist', resolution(track('first'), track('second'), track('third'))]
      ])
    });
    await harness.manager.play(
      harness.makeInteraction() as never,
      'playlist',
      harness.channel as never
    );
    const queue = harness.manager.getQueue('guild')!;
    let entered!: () => void;
    const editing = new Promise<void>(resolve => {
      entered = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    harness.message.edit.mockImplementationOnce(async () => {
      entered();
      await held;
      return harness.message;
    });
    const advancing = (harness.manager as any).handleTrackEnd(queue);
    await editing;
    harness.player.state = { status: AudioPlayerStatus.Idle };
    harness.player.emit(AudioPlayerStatus.Idle);
    release();
    await advancing;
    expect(queue.currentIndex).toBe(2);
    expect(harness.source.preparePlayback).toHaveBeenCalledTimes(3);
    await harness.manager.stopAll();
  });

  test('prepares audio before joining voice and commits a persistent queue', async () => {
    const harness = createHarness();
    const interaction = harness.makeInteraction();

    await harness.manager.play(interaction as never, 'first', harness.channel as never);

    expect(harness.source.preparePlayback).toHaveBeenCalledTimes(1);
    expect(harness.runtime.joinVoice).toHaveBeenCalledTimes(1);
    expect(harness.source.preparePlayback.mock.invocationCallOrder[0]).toBeLessThan(
      harness.runtime.joinVoice.mock.invocationCallOrder[0] ?? Infinity
    );
    expect(harness.manager.getQueue('guild')).toMatchObject({
      songs: [{ title: 'first' }],
      persistentMessage: { id: 'player-message' },
      isFinished: false
    });
    expect(harness.coordinator.getActiveActivity('guild')).toMatchObject({
      type: 'radio',
      reserved: false
    });
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({ components: expect.any(Array), allowedMentions: { parse: [] } })
    );
  });

  test('appends to the active player without creating a second voice connection', async () => {
    const results = new Map([
      ['first', resolution(track('first'))],
      ['second', resolution(track('second'))]
    ]);
    const harness = createHarness({ sourceResults: results });
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    const appendInteraction = harness.makeInteraction('append');

    await harness.manager.play(appendInteraction as never, 'second', harness.channel as never);

    expect(harness.manager.getQueue('guild')?.songs.map(song => song.title)).toEqual([
      'first',
      'second'
    ]);
    expect(harness.runtime.joinVoice).toHaveBeenCalledTimes(1);
    expect(harness.source.preparePlayback).toHaveBeenCalledTimes(1);
    expect(appendInteraction.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Added to queue at #2') })
    );
  });

  test('fully releases a failed startup so speech can reserve immediately', async () => {
    const harness = createHarness({ prepareError: new Error('extractor failed with private URL') });
    const interaction = harness.makeInteraction();

    await harness.manager.play(interaction as never, 'first', harness.channel as never);

    expect(harness.manager.getQueue('guild')).toBeNull();
    expect(harness.runtime.joinVoice).not.toHaveBeenCalled();
    expect(harness.coordinator.getActiveActivity('guild')).toBeNull();
    expect(harness.coordinator.reserveExclusive('guild', 'speech', 'voice').acquired).toBe(true);
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: 'Failed to play audio. Please check the URL and try again.',
        allowedMentions: { parse: [] }
      })
    );
  });

  test('does not retain a pending queue when the selected channel is empty', async () => {
    const harness = createHarness();
    harness.setHumans(false);
    const interaction = harness.makeInteraction();

    await harness.manager.play(interaction as never, 'first', harness.channel as never);

    expect(harness.manager.hasActiveQueue('guild')).toBe(false);
    expect(harness.coordinator.getActiveActivity('guild')).toBeNull();
    expect(harness.source.resolve).not.toHaveBeenCalled();
    expect(harness.source.preparePlayback).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: expect.stringContaining('non-bot user') })
    );
  });

  test('a replacement startup cancels and rolls back superseded preparation', async () => {
    const results = new Map([
      ['first', resolution(track('first'))],
      ['second', resolution(track('second'))]
    ]);
    const harness = createHarness({ sourceResults: results });
    let firstStarted!: () => void;
    const started = new Promise<void>(resolve => {
      firstStarted = resolve;
    });
    let calls = 0;
    harness.source.preparePlayback.mockImplementation(async (_url, options) => {
      calls += 1;
      if (calls > 1) {
        const stream = new PassThrough();
        const process = { kill: mock(() => true) };
        const playback = {
          stream,
          type: 0,
          process,
          source: 'yt-dlp',
          detachCancellation: mock(() => {})
        } as unknown as PreparedRadioPlayback;
        harness.prepared.push(playback);
        harness.processes.push(process);
        return playback;
      }
      firstStarted();
      return new Promise((_, reject) => {
        options?.signal?.addEventListener(
          'abort',
          () => reject(new RadioError('PLAYBACK_CANCELLED', 'superseded')),
          { once: true }
        );
      });
    });

    const first = harness.manager.play(
      harness.makeInteraction('first-command') as never,
      'first',
      harness.channel as never
    );
    await started;
    const second = harness.manager.play(
      harness.makeInteraction('second-command') as never,
      'second',
      harness.channel as never
    );
    await Promise.all([first, second]);

    expect(harness.manager.getQueue('guild')?.songs[0]?.title).toBe('second');
    expect(harness.runtime.joinVoice).toHaveBeenCalledTimes(1);
    expect(harness.coordinator.getActiveActivity('guild')).toMatchObject({ type: 'radio' });
  });

  test('blocks radio while a committed speech session owns the guild', async () => {
    const harness = createHarness();
    const speech = harness.coordinator.reserveExclusive('guild', 'speech', 'voice');
    if (!speech.acquired) throw new Error('reservation failed');
    harness.coordinator.commit('guild', speech.token, {});
    const interaction = harness.makeInteraction();

    await harness.manager.play(interaction as never, 'first', harness.channel as never);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('voice chat is already active') })
    );
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(harness.source.resolve).not.toHaveBeenCalled();
  });

  test('rejects controls from an old player message without mutating the queue', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    const stale = harness.makeButton('radio:pause', 'old-message');

    expect(await harness.manager.handleButtonInteraction(stale as never)).toBe(true);
    expect(stale.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('stale') })
    );
    expect(harness.player.pause).not.toHaveBeenCalled();
  });

  test('rejects a member timed out while a repeat control waits', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    const queue = harness.manager.getQueue('guild')!;
    const advance = Promise.withResolvers<void>();
    queue.advanceCompletion = advance.promise;
    const repeat = harness.makeButton('radio:repeat');
    const effect = harness.manager.handleButtonInteraction(repeat as never);
    await Bun.sleep(0);
    expect(repeat.deferUpdate).toHaveBeenCalledTimes(1);
    harness.channel.guild.members.cache.set(repeat.user.id, {
      isCommunicationDisabled: () => true
    });
    advance.resolve();
    await effect;
    expect(queue.repeatMode).toBe(0);
    expect(repeat.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('need access') })
    );
  });

  test('cycles repeat controls and pauses the current player', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );

    const repeat = harness.makeButton('radio:repeat');
    await harness.manager.handleButtonInteraction(repeat as never);
    expect(harness.manager.getQueue('guild')?.repeatMode).toBe(1);

    const pause = harness.makeButton('radio:pause');
    await harness.manager.handleButtonInteraction(pause as never);
    expect(harness.manager.getQueue('guild')?.isPaused).toBe(true);
    expect(harness.player.pause).toHaveBeenCalledTimes(1);
  });

  test('returns the no-next response without deferring the button', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    const skip = harness.makeButton('radio:skip');

    await harness.manager.handleButtonInteraction(skip as never);

    expect(skip.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'No more songs in the queue!', flags: 64 })
    );
    expect(skip.deferUpdate).not.toHaveBeenCalled();
  });

  test('Stop tears down the player, stream, child process, connection, queue, and lease', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    const stop = harness.makeButton('radio:stop');

    await harness.manager.handleButtonInteraction(stop as never);

    expect(harness.manager.getQueue('guild')).toBeNull();
    expect(harness.coordinator.getActiveActivity('guild')).toBeNull();
    expect(harness.player.stop).toHaveBeenCalled();
    expect(harness.connection.destroy).toHaveBeenCalled();
    expect(harness.processes[0]?.kill).toHaveBeenCalledWith('SIGKILL');
    expect(harness.prepared[0]?.stream.destroyed).toBe(true);
    expect(stop.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ components: [], allowedMentions: { parse: [] } })
    );
  });

  test('disconnects after the last human leaves the radio channel', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    harness.setHumans(false);

    expect(
      harness.manager.handleVoiceStateUpdate(
        { guild: { id: 'guild' }, channelId: 'voice' } as never,
        { guild: { id: 'guild' }, channelId: null } as never
      )
    ).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(harness.manager.getQueue('guild')).toBeNull();
    expect(harness.connection.destroy).toHaveBeenCalled();
  });

  test('stops radio when the bot moves while listeners remain in the original channel', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    harness.connection.joinConfig.channelId = 'other-room';

    expect(
      harness.manager.handleVoiceStateUpdate(
        { guild: { id: 'guild' }, channelId: 'voice' } as never,
        { guild: { id: 'guild' }, channelId: 'other-room' } as never
      )
    ).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(harness.manager.getQueue('guild')).toBeNull();
    expect(harness.coordinator.getActiveActivity('guild')).toBeNull();
    expect(harness.connection.destroy).toHaveBeenCalledTimes(1);
  });

  test('stopAll is idempotent and leaves no queue or guild lease', async () => {
    const harness = createHarness();
    await harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );

    await harness.manager.stopAll('test');
    await harness.manager.stopAll('test-again');

    expect(harness.manager.getQueue('guild')).toBeNull();
    expect(harness.coordinator.getActiveActivity('guild')).toBeNull();
    expect(harness.connection.destroy).toHaveBeenCalledTimes(1);
  });

  test('limits concurrent metadata lookups in one guild before invoking the resolver', async () => {
    const h = createHarness();
    const started = Promise.withResolvers<void>();
    let running = 0;
    h.source.resolve.mockImplementation(async (_link: string, signal?: AbortSignal) => {
      if (++running === 2) started.resolve();
      return new Promise<RadioSourceResolution>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
      });
    });
    const play = () => h.manager.play(h.makeInteraction() as never, 'first', h.channel as never);
    const pending = [play(), play()];
    try {
      await started.promise;
      await play();
      expect(h.source.resolve).toHaveBeenCalledTimes(2);
    } finally {
      await h.manager.stopAll('test');
      await Promise.all(pending);
    }
  });

  test('shutdown aborts source resolution and prevents a late voice join', async () => {
    const harness = createHarness();
    harness.source.resolve.mockImplementation(
      async (_link: string, signal?: AbortSignal): Promise<RadioSourceResolution> =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new RadioError('PLAYBACK_CANCELLED', 'shutdown')),
            { once: true }
          );
        })
    );
    const operation = harness.manager.play(
      harness.makeInteraction() as never,
      'first',
      harness.channel as never
    );
    await new Promise(resolve => setTimeout(resolve, 0));

    await harness.manager.stopAll('shutdown');
    await operation;

    expect(harness.runtime.joinVoice).not.toHaveBeenCalled();
    expect(harness.manager.hasActiveQueue('guild')).toBe(false);
    expect(harness.coordinator.getActiveActivity('guild')).toBeNull();
  });
});
