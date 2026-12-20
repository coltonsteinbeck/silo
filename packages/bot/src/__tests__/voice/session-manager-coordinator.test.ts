import { EventEmitter } from 'node:events';
import { VoiceConnectionStatus } from '@discordjs/voice';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { guildVoiceCoordinator } from '../../voice/guild-voice-coordinator';
import { VoiceSessionManager } from '../../voice/session-manager';

const channel = {
  id: 'voice',
  name: 'Voice',
  guild: { id: 'guild', voiceAdapterCreator: {} }
};

const connection = () =>
  Object.assign(new EventEmitter(), {
    joinConfig: { channelId: channel.id },
    state: { status: VoiceConnectionStatus.Ready },
    destroy: mock(function (this: { state: { status: string } }) {
      this.state = { status: VoiceConnectionStatus.Destroyed };
    })
  });

function changeState(value: ReturnType<typeof connection>, status: VoiceConnectionStatus): void {
  const previous = value.state;
  value.state = { status };
  value.emit('stateChange', previous, value.state);
}

describe('VoiceSessionManager guild voice coordination', () => {
  beforeEach(() => guildVoiceCoordinator.clear());
  afterEach(() => guildVoiceCoordinator.clear());

  test('releases the join reservation when the initial connection is destroyed', async () => {
    const pending = connection();
    pending.state.status = VoiceConnectionStatus.Connecting;
    const waiting = Promise.withResolvers<void>();
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => pending) as never,
      waitForState: (_connection, _status, _timeout, signal) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
          waiting.resolve();
        })
    });
    const joined = manager.joinChannel(channel as never);
    await waiting.promise;
    pending.state.status = VoiceConnectionStatus.Destroyed;
    pending.emit('stateChange', { status: VoiceConnectionStatus.Connecting }, pending.state);
    await expect(joined).rejects.toThrow('Failed to connect');
    expect(guildVoiceCoordinator.getActiveActivity('guild')).toBeNull();
    expect(pending.listenerCount('stateChange')).toBe(1);
  });

  test('active radio prevents speech from joining voice', async () => {
    const radio = guildVoiceCoordinator.reserveExclusive('guild', 'radio', 'music');
    if (!radio.acquired) throw new Error('reservation failed');
    guildVoiceCoordinator.commit('guild', radio.token, {});
    const joinVoice = mock(() => connection());
    const manager = new VoiceSessionManager({
      joinVoice: joinVoice as never,
      waitForState: mock(async value => value)
    });

    expect(manager.joinChannel(channel as never)).rejects.toThrow('radio playback is active');
    expect(joinVoice).not.toHaveBeenCalled();
  });

  test('failed speech connection creation immediately makes radio eligible', async () => {
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => {
        throw new Error('voice join failed');
      }) as never,
      waitForState: mock(async value => value)
    });

    expect(manager.joinChannel(channel as never)).rejects.toThrow('voice join failed');
    expect(guildVoiceCoordinator.getActiveActivity('guild')).toBeNull();
    expect(guildVoiceCoordinator.reserveExclusive('guild', 'radio', 'music').acquired).toBe(true);
  });

  test('failed speech readiness destroys the connection and releases its lease', async () => {
    const created = connection();
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => created) as never,
      waitForState: mock(async () => {
        throw new Error('timeout');
      })
    });

    expect(manager.joinChannel(channel as never)).rejects.toThrow('Failed to connect');
    expect(created.destroy).toHaveBeenCalledTimes(1);
    expect(guildVoiceCoordinator.getActiveActivity('guild')).toBeNull();
  });

  test('adapter teardown before speech readiness leaves the guild available', async () => {
    const created = connection();
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => created) as never,
      waitForState: mock(async () => {
        created.state.status = VoiceConnectionStatus.Destroyed;
        throw new Error('adapter closed');
      })
    });

    await expect(manager.joinChannel(channel as never)).rejects.toThrow('Failed to connect');
    expect(created.destroy).not.toHaveBeenCalled();
    expect(guildVoiceCoordinator.reserveExclusive('guild', 'radio', 'music').acquired).toBe(true);
  });

  test.each(['ready', 'timeout'] as const)(
    'a superseded speech join does not destroy the successor after %s',
    async result => {
      const connectionInUse = connection();
      const waiting = Promise.withResolvers<void>();
      const original = new VoiceSessionManager({
        joinVoice: mock(() => connectionInUse) as never,
        waitForState: async value => {
          await waiting.promise;
          if (result === 'timeout') throw new Error('timeout');
          return value;
        }
      });
      const successor = new VoiceSessionManager({
        joinVoice: mock(() => connectionInUse) as never,
        waitForState: async value => value
      });
      const originalJoin = original.joinChannel(channel as never);
      guildVoiceCoordinator.clear();
      await successor.joinChannel(channel as never);
      waiting.resolve();
      await expect(originalJoin).rejects.toThrow(
        result === 'ready' ? 'ownership changed' : 'before the timeout'
      );
      expect(connectionInUse.destroy).not.toHaveBeenCalled();
      expect(successor.hasSession('guild')).toBe(true);
      await successor.leaveGuild('guild');
    }
  );

  test('destroys a failed join once its reservation has expired without a successor', async () => {
    const created = connection();
    const waiting = Promise.withResolvers<void>();
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => created) as never,
      waitForState: async value => {
        await waiting.promise;
        return value;
      }
    });
    const starting = manager.joinChannel(channel as never);
    guildVoiceCoordinator.clear();
    waiting.resolve();
    await expect(starting).rejects.toThrow('ownership changed');
    expect(created.destroy).toHaveBeenCalledTimes(1);
  });

  test('reusing a connection retires the previous reconnect listeners and deadline', async () => {
    const reused = connection();
    const manager = new VoiceSessionManager(
      { joinVoice: mock(() => reused) as never, waitForState: async value => value },
      15
    );
    await manager.joinChannel(channel as never);
    const oldStateChanged = reused.listeners('stateChange').at(-1)!;
    changeState(reused, VoiceConnectionStatus.Disconnected);
    await manager.leaveGuild('guild');
    expect(reused.listenerCount('stateChange')).toBe(1);
    expect(reused.listenerCount(VoiceConnectionStatus.Destroyed)).toBe(0);
    reused.state.status = VoiceConnectionStatus.Ready;
    await manager.joinChannel(channel as never);
    oldStateChanged();
    await Bun.sleep(30);
    expect(manager.hasSession('guild')).toBe(true);
    expect(reused.listenerCount('stateChange')).toBe(2);
    expect(reused.listenerCount(VoiceConnectionStatus.Destroyed)).toBe(1);
    expect(reused.listenerCount('error')).toBe(1);
    await manager.leaveGuild('guild');
  });

  test.each([VoiceConnectionStatus.Disconnected, VoiceConnectionStatus.Connecting])(
    'a stalled reconnect from %s stops and settles the active speaker',
    async firstState => {
      const created = connection();
      const disconnect = mock(async () => 0);
      const onEnd = mock(async (_elapsedMs: number) => {});
      const manager = new VoiceSessionManager(
        {
          joinVoice: mock(() => created) as never,
          waitForState: async value => value,
          createRealtimeSession: () =>
            ({
              connect: async () => {},
              disconnect,
              attachConnection: mock()
            }) as never
        },
        15
      );
      await manager.joinChannel(channel as never);
      await manager.startSpeaking('guild', 'speaker', 'fixture', { onEnd });
      changeState(created, firstState);
      changeState(created, VoiceConnectionStatus.Connecting);
      await Bun.sleep(35);
      expect(manager.hasSession('guild')).toBe(false);
      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(created.destroy).toHaveBeenCalledTimes(1);
      expect(guildVoiceCoordinator.getActiveActivity('guild')).toBeNull();
    }
  );

  test('leaving voice settles the active speaker and leaves other requests alone', async () => {
    const firstConnection = connection();
    const secondConnection = connection();
    const pendingConnections = [firstConnection, secondConnection];
    const disconnect = mock(async () => 0);
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => pendingConnections.shift()) as never,
      waitForState: async value => value,
      createRealtimeSession: () =>
        ({
          connect: async () => {},
          disconnect,
          attachConnection: mock()
        }) as never
    });
    await manager.joinChannel(channel as never);
    const firstEnd = mock();
    const secondEnd = mock();
    await manager.startSpeaking('guild', 'first', 'fixture', { onEnd: firstEnd });

    manager.handleRequesterVoiceState('guild', 'first', channel.id);
    manager.handleRequesterVoiceState('guild', 'other-member', null);
    expect(firstEnd).not.toHaveBeenCalled();

    manager.handleRequesterVoiceState('guild', 'first', 'other-channel');
    await Bun.sleep(0);
    expect(firstEnd).toHaveBeenCalledTimes(1);
    expect(firstConnection.destroy).toHaveBeenCalledTimes(1);
    expect(guildVoiceCoordinator.getActiveActivity('guild')).toBeNull();

    await manager.joinChannel(channel as never);
    await manager.startSpeaking('guild', 'second', 'fixture', { onEnd: secondEnd });
    manager.handleRequesterVoiceState('guild', 'first', null);
    expect(secondEnd).not.toHaveBeenCalled();
    expect(manager.isUserSpeaking('guild', 'second')).toBe(true);
    await manager.leaveGuild('guild');
    expect(disconnect).toHaveBeenCalledTimes(2);
  });

  test('readiness within the reconnect grace keeps the active voice session', async () => {
    const created = connection();
    const manager = new VoiceSessionManager(
      { joinVoice: mock(() => created) as never, waitForState: async value => value },
      15
    );
    await manager.joinChannel(channel as never);
    changeState(created, VoiceConnectionStatus.Connecting);
    changeState(created, VoiceConnectionStatus.Ready);
    await Bun.sleep(30);
    expect(manager.hasSession('guild')).toBe(true);
    expect(created.destroy).not.toHaveBeenCalled();
    await manager.leaveGuild('guild');
  });

  test.each([true, false])(
    'a null bot channel waits for original-channel readiness during reconnect (value) [case %#]',
    async recovered => {
      const created = connection();
      const manager = new VoiceSessionManager(
        { joinVoice: mock(() => created) as never, waitForState: async value => value },
        15
      );
      await manager.joinChannel(channel as never);
      manager.handleBotVoiceState('guild', null);
      expect(manager.hasSession('guild')).toBe(true);
      expect(created.destroy).not.toHaveBeenCalled();
      if (recovered) manager.handleBotVoiceState('guild', channel.id);
      await Bun.sleep(30);
      expect(manager.hasSession('guild')).toBe(recovered);
      if (recovered) await manager.leaveGuild('guild');
      expect(created.destroy).toHaveBeenCalledTimes(1);
    }
  );

  test('a join waits past old-channel readiness for the requested channel', async () => {
    const reused = connection();
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => reused) as never,
      waitForState: async value => value
    });
    const requested = { ...channel, id: 'requested-channel' };
    const pending = manager.joinChannel(requested as never);
    await Promise.resolve();
    expect(manager.hasSession('guild')).toBe(false);
    reused.joinConfig.channelId = requested.id;
    reused.emit('stateChange', reused.state, reused.state);
    expect(await pending).toBe(reused as never);
    expect(manager.hasSession('guild')).toBe(true);
    await manager.leaveGuild('guild');
  });

  test('shutdown aborts an uncommitted Discord join and releases its voice slot', async () => {
    const created = connection();
    changeState(created, VoiceConnectionStatus.Connecting);
    const waiting = Promise.withResolvers<void>();
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => created) as never,
      waitForState: (_connection, _state, _timeout, signal) => {
        waiting.resolve();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
    });
    const joining = manager.joinChannel(channel as never);
    await waiting.promise;
    manager.shutdown();
    await expect(joining).rejects.toThrow('Failed to connect to Discord voice');
    expect(manager.hasSession('guild')).toBe(false);
    expect(guildVoiceCoordinator.getActiveActivity('guild')).toBeNull();
    expect(created.destroy).toHaveBeenCalledTimes(1);
  });

  test('committed speech session remains reusable and releases on leave', async () => {
    const created = connection();
    const joinVoice = mock(() => created);
    const manager = new VoiceSessionManager({
      joinVoice: joinVoice as never,
      waitForState: mock(async value => value)
    });

    expect(await manager.joinChannel(channel as never)).toBe(created as never);
    expect(await manager.joinChannel(channel as never)).toBe(created as never);
    expect(joinVoice).toHaveBeenCalledTimes(1);
    expect(guildVoiceCoordinator.getActiveActivity('guild')).toMatchObject({
      type: 'speech',
      reserved: false
    });

    await manager.leaveGuild('guild');
    expect(created.destroy).toHaveBeenCalledTimes(1);
    expect(guildVoiceCoordinator.getActiveActivity('guild')).toBeNull();
  });

  test('a paid speaker is bounded and settled exactly once when the provider closes', async () => {
    let providerClosed: (() => void) | undefined;
    const connect = mock(async () => {});
    const disconnect = mock(async () => 1);
    const beforeConnect = mock(async () => {});
    const onEnd = mock(async (_durationMs: number) => {});
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => connection()) as never,
      waitForState: mock(async value => value),
      createRealtimeSession: (_apiKey, _userId, options) => {
        providerClosed = options?.onClose;
        return { connect, disconnect, attachConnection: mock() } as never;
      }
    });

    await manager.joinChannel(channel as never);
    await manager.startSpeaking('guild', 'member', 'synthetic', {
      beforeConnect,
      onEnd,
      maxDurationMs: 1000
    });
    await expect(manager.joinChannel({ ...channel, id: 'other' } as never)).rejects.toThrow(
      'another channel'
    );
    providerClosed?.();
    providerClosed?.();
    await Promise.resolve();

    expect(beforeConnect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(manager.hasSession('guild')).toBe(false);
  });

  test('expiry disconnects and settles the bounded paid session', async () => {
    const disconnect = mock(async () => 1);
    const onEnd = mock(async (_durationMs: number) => {});
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => connection()) as never,
      waitForState: mock(async value => value),
      createRealtimeSession: () =>
        ({ connect: async () => {}, disconnect, attachConnection: mock() }) as never
    });
    await manager.joinChannel(channel as never);
    await manager.startSpeaking('guild', 'member', 'synthetic', { onEnd, maxDurationMs: 1 });
    await Bun.sleep(10);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(manager.isUserSpeaking('guild', 'member')).toBe(false);
  });

  test('rejects readiness after the speaker has already stopped', async () => {
    const connecting = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const disconnect = mock(async () => 1);
    const onEnd = mock(async (_durationMs: number) => {});
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => connection()) as never,
      waitForState: mock(async value => value),
      createRealtimeSession: () =>
        ({
          connect: () => {
            connecting.resolve();
            return ready.promise;
          },
          disconnect
        }) as never
    });
    await manager.joinChannel(channel as never);

    const speaking = manager.startSpeaking('guild', 'member', 'synthetic', { onEnd });
    await connecting.promise;
    await manager.stopSpeaking('guild', 'member');
    ready.resolve();

    await expect(speaking).rejects.toThrow('Voice connection stopped before speech started');
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(manager.isUserSpeaking('guild', 'member')).toBe(false);
  });

  test('a second speaker cannot replace the active subscription or enter quota authorization', async () => {
    const created = connection();
    const attachConnection = mock();
    const connect = mock(async () => {});
    const disconnect = mock(async () => {});
    const authorize = mock();
    const beforeConnect = mock(async () => {});
    const onEnd = mock();
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => created) as never,
      waitForState: async value => value,
      createRealtimeSession: () => ({ connect, disconnect, attachConnection }) as never
    });
    await manager.joinChannel(channel as never);
    const starting = manager.startSpeaking('guild', 'first', 'synthetic', { onEnd });
    const second = () =>
      manager.startSpeaking('guild', 'second', 'synthetic', {
        beforeConnect,
        authorizeConnection: authorize
      });

    await expect(second()).rejects.toThrow('already has an active speaker');
    await starting;
    await expect(second()).rejects.toThrow('already has an active speaker');
    expect(beforeConnect).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(attachConnection.mock.calls).toEqual([[created]]);
    expect(disconnect).not.toHaveBeenCalled();
    expect(manager.isUserSpeaking('guild', 'first')).toBe(true);

    manager.handleBotVoiceState('guild', channel.id);
    expect(created.destroy).not.toHaveBeenCalled();
    manager.handleBotVoiceState('guild', 'other');
    expect(created.destroy).toHaveBeenCalledTimes(1);
    expect(manager.hasSession('guild')).toBe(false);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(guildVoiceCoordinator.getActiveActivity('guild')).toBeNull();
  });

  test('releases a voice join when its connection closes in a different channel', async () => {
    const created = connection();
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => created) as never,
      waitForState: async value => {
        created.joinConfig.channelId = 'other';
        return value;
      }
    });
    const pending = manager.joinChannel(channel as never);
    await Promise.resolve();
    created.state.status = VoiceConnectionStatus.Destroyed;
    created.emit('stateChange', created.state, created.state);
    await expect(pending).rejects.toThrow('Failed to connect to Discord voice');
    expect(created.destroy).not.toHaveBeenCalled();
    expect(manager.hasSession('guild')).toBe(false);
    expect(guildVoiceCoordinator.getActiveActivity('guild')).toBeNull();
  });

  test.each(['before provider', 'after provider'] as const)(
    'stops speech when Discord changes %s connection',
    async phase => {
      const created = connection();
      const authorize = mock();
      const attachConnection = mock();
      const onEnd = mock();
      const connect = mock(async () => {
        if (phase === 'after provider') created.joinConfig.channelId = 'other';
      });
      const manager = new VoiceSessionManager({
        joinVoice: mock(() => created) as never,
        waitForState: async value => value,
        createRealtimeSession: () =>
          ({ connect, attachConnection, disconnect: async () => {} }) as never
      });
      await manager.joinChannel(channel as never);

      await expect(
        manager.startSpeaking('guild', 'member', 'synthetic', {
          beforeConnect: async () => {
            if (phase === 'before provider')
              created.state.status = VoiceConnectionStatus.Disconnected;
          },
          authorizeConnection: authorize,
          onEnd
        })
      ).rejects.toThrow('before speech started');
      expect(attachConnection).not.toHaveBeenCalled();
      const authorized = phase === 'after provider' ? 1 : 0;
      expect(authorize).toHaveBeenCalledTimes(authorized);
      expect(connect).toHaveBeenCalledTimes(authorized);
      expect(onEnd).toHaveBeenCalledTimes(authorized);
      expect(manager.hasSession('guild')).toBe(false);
    }
  );

  test('the runtime records every active speaker before asynchronous shutdown', async () => {
    const disconnect = mock(async () => 0);
    const onEnd = mock((_durationMs: number, _shuttingDown: boolean) => {});
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => connection()) as never,
      waitForState: mock(async value => value),
      createRealtimeSession: () =>
        ({ connect: async () => {}, disconnect, attachConnection: mock() }) as never
    });
    await manager.joinChannel(channel as never);
    await manager.startSpeaking('guild', 'first', 'synthetic', { onEnd });
    await manager.joinChannel({
      ...channel,
      guild: { ...channel.guild, id: 'other-guild' }
    } as never);
    await manager.startSpeaking('other-guild', 'second', 'synthetic', { onEnd });

    manager.shutdown();

    expect(onEnd.mock.calls.map(([, shuttingDown]) => shuttingDown)).toEqual([true, true]);
    expect(disconnect).not.toHaveBeenCalled();
    await expect(manager.startSpeaking('guild', 'third', 'synthetic', { onEnd })).rejects.toThrow(
      'Voice is shutting down'
    );
    await manager.stopSpeaking('other-guild', 'second');
    expect(onEnd).toHaveBeenCalledTimes(2);
  });

  test('a pending voice join cannot claim the guild after shutdown', async () => {
    const created = connection();
    const ready = Promise.withResolvers<void>();
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => created) as never,
      waitForState: async value => {
        await ready.promise;
        return value;
      }
    });
    const joining = manager.joinChannel(channel as never);
    manager.shutdown();
    ready.resolve();

    await expect(joining).rejects.toThrow('Voice is shutting down');
    expect(created.destroy).toHaveBeenCalledTimes(1);
    expect(guildVoiceCoordinator.getActiveActivity('guild')).toBeNull();
  });

  test('does not measure voice when authorization rejects before the provider call', async () => {
    let stillPresent = true;
    const connect = mock(async () => {});
    const onEnd = mock(async (_durationMs: number) => {});
    const manager = new VoiceSessionManager({
      joinVoice: mock(() => connection()) as never,
      waitForState: mock(async value => value),
      createRealtimeSession: () => ({ connect, disconnect: async () => 0 }) as never
    });
    await manager.joinChannel(channel as never);

    await expect(
      manager.startSpeaking('guild', 'member', 'synthetic', {
        beforeConnect: async () => {
          stillPresent = false;
        },
        authorizeConnection: () => {
          if (!stillPresent) throw new Error('requester left');
        },
        onEnd
      })
    ).rejects.toThrow('requester left');

    expect(connect).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
    expect(manager.hasSession('guild')).toBe(false);
  });
});
