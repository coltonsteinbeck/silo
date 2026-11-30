import { expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import {
  getVoiceConnection,
  Networking,
  VoiceConnectionStatus,
  type DiscordGatewayAdapterLibraryMethods
} from '@discordjs/voice';
import {
  getConfirmedVoiceChannelId,
  isVoiceReadyInChannel,
  joinSiloVoiceChannel
} from '../../voice/join-voice-channel';

test.each(['server-first', 'state-first', 'replacement-server-first'])(
  'voice starts the handshake with %s gateway packets',
  async order => {
    const guildId = '1';
    const channelId = '2';
    const destroyAdapter = mock(() => {});
    const sendPayload = mock(() => true);
    const makeSocket = () => Object.assign(new EventEmitter(), { destroy: mock(() => {}) });
    const openSocket = spyOn(
      Networking.prototype as unknown as { createWebSocket: typeof makeSocket },
      'createWebSocket'
    ).mockImplementation(makeSocket);
    let adapter: DiscordGatewayAdapterLibraryMethods | undefined;
    const connection = joinSiloVoiceChannel({
      guildId,
      channelId,
      adapterCreator: methods => {
        adapter = methods;
        return { destroy: destroyAdapter, sendPayload };
      }
    });

    try {
      if (!adapter) throw new Error('Voice adapter was not initialized');
      const voiceAdapter = adapter;
      const requestChannel = (target: string) =>
        joinSiloVoiceChannel({
          guildId,
          channelId: target,
          adapterCreator: () => {
            throw new Error('Expected to reuse the voice adapter');
          }
        });
      const serverUpdate = (endpoint: string | null = 'voice.example.invalid') =>
        voiceAdapter.onVoiceServerUpdate({
          guild_id: guildId,
          endpoint,
          token: 'fixture-token'
        });
      const stateUpdate = (sessionId = 'fixture-session', target: string | null = channelId) =>
        voiceAdapter.onVoiceStateUpdate({
          guild_id: guildId,
          channel_id: target,
          user_id: '3',
          session_id: sessionId,
          deaf: false,
          mute: false,
          self_deaf: false,
          self_mute: false,
          self_video: false,
          suppress: false,
          request_to_speak_timestamp: null
        });

      const [first, second] =
        order === 'state-first' ? [stateUpdate, serverUpdate] : [serverUpdate, stateUpdate];
      if (order === 'replacement-server-first') serverUpdate(null);
      first();
      expect(connection.state.status).toBe(
        order === 'replacement-server-first'
          ? VoiceConnectionStatus.Disconnected
          : VoiceConnectionStatus.Signalling
      );
      expect(openSocket).not.toHaveBeenCalled();
      second();
      expect(connection.state.status).toBe(VoiceConnectionStatus.Connecting);
      expect(openSocket).toHaveBeenCalledTimes(1);
      stateUpdate();
      expect(openSocket).toHaveBeenCalledTimes(1);

      serverUpdate('new-voice.example.invalid');
      stateUpdate('new-fixture-session');
      expect(openSocket).toHaveBeenCalledTimes(3);

      const state = connection.state;
      if (state.status !== VoiceConnectionStatus.Connecting)
        throw new Error('Expected a handshake');
      expect(state.networking.state).toMatchObject({
        connectionOptions: {
          endpoint: 'new-voice.example.invalid',
          sessionId: 'new-fixture-session'
        }
      });
      stateUpdate('new-fixture-session');
      expect(openSocket).toHaveBeenCalledTimes(3);

      stateUpdate('moved-fixture-session', '4');
      expect(openSocket).toHaveBeenCalledTimes(3);
      serverUpdate('moved-voice.example.invalid');
      expect(openSocket).toHaveBeenCalledTimes(4);
      const moved = connection.state;
      if (moved.status !== VoiceConnectionStatus.Connecting)
        throw new Error('Expected a move handshake');
      expect(moved.networking.state).toMatchObject({
        connectionOptions: {
          endpoint: 'moved-voice.example.invalid',
          sessionId: 'moved-fixture-session'
        }
      });

      requestChannel('5');
      serverUpdate('requested-move.example.invalid');
      expect(openSocket).toHaveBeenCalledTimes(4);
      expect(isVoiceReadyInChannel(connection, '5')).toBe(false);
      stateUpdate('old-state', '4');
      expect(openSocket).toHaveBeenCalledTimes(4);
      stateUpdate('requested-session', '5');
      expect(openSocket).toHaveBeenCalledTimes(5);
      const requested = connection.state;
      if (requested.status !== VoiceConnectionStatus.Connecting)
        throw new Error('Expected requested move');
      expect(requested.networking.state).toMatchObject({
        connectionOptions: {
          endpoint: 'requested-move.example.invalid',
          sessionId: 'requested-session',
          channelId: '5'
        }
      });

      serverUpdate('failover.example.invalid');
      const readyFailover = getVoiceConnection(guildId)?.state;
      if (readyFailover?.status !== VoiceConnectionStatus.Connecting)
        throw new Error('Expected failover handshake');
      connection.state = { ...readyFailover, status: VoiceConnectionStatus.Ready };
      stateUpdate('requested-session', '5');
      expect(openSocket).toHaveBeenCalledTimes(6);
      stateUpdate('unexpected-move-session', '6');
      expect(openSocket).toHaveBeenCalledTimes(6);
      serverUpdate('channel-six.example.invalid');
      expect(openSocket).toHaveBeenCalledTimes(7);

      requestChannel('7');
      requestChannel('6');
      serverUpdate('return-to-six.example.invalid');
      stateUpdate('superseded-session', '7');
      expect(openSocket).toHaveBeenCalledTimes(7);
      stateUpdate('returned-session', '6');
      expect(openSocket).toHaveBeenCalledTimes(8);
      const returned = getVoiceConnection(guildId)?.state;
      if (returned?.status !== VoiceConnectionStatus.Connecting)
        throw new Error('Expected return handshake');
      expect(returned.networking.state).toMatchObject({
        connectionOptions: {
          endpoint: 'return-to-six.example.invalid',
          sessionId: 'returned-session',
          channelId: '6'
        }
      });

      connection.state = { ...returned, status: VoiceConnectionStatus.Ready };
      connection.rejoin({ channelId: '6', selfDeaf: true, selfMute: true });
      stateUpdate('returned-session', '6');
      expect(isVoiceReadyInChannel(connection, '6')).toBe(true);
      expect(openSocket).toHaveBeenCalledTimes(8);

      (connection as unknown as { onNetworkingClose: (code: number) => void }).onNetworkingClose(
        4006
      );
      serverUpdate('reconnected.example.invalid');
      expect(openSocket).toHaveBeenCalledTimes(8);
      stateUpdate('reconnected-session', '6');
      expect(openSocket).toHaveBeenCalledTimes(9);
      expect(connection.state).toMatchObject({
        status: VoiceConnectionStatus.Connecting,
        networking: {
          state: {
            connectionOptions: {
              endpoint: 'reconnected.example.invalid',
              sessionId: 'reconnected-session'
            }
          }
        }
      });
      requestChannel('7');
      stateUpdate('stale-attempt-session', '7');
      serverUpdate(null);
      expect(connection.state).toHaveProperty('status', VoiceConnectionStatus.Disconnected);
      requestChannel('7');
      serverUpdate('fresh-attempt.example.invalid');
      expect(openSocket).toHaveBeenCalledTimes(9);
      stateUpdate('fresh-attempt-session', '7');
      expect(openSocket).toHaveBeenCalledTimes(10);
      expect(connection.state).toMatchObject({
        networking: { state: { connectionOptions: { sessionId: 'fresh-attempt-session' } } }
      });

      requestChannel('8');
      stateUpdate('state-first-session', '8');
      serverUpdate(null);
      serverUpdate('state-first.example.invalid');
      expect(openSocket).toHaveBeenCalledTimes(11);
      expect(connection.state).toMatchObject({
        networking: { state: { connectionOptions: { sessionId: 'state-first-session' } } }
      });
      const lastConnectionState = getVoiceConnection(guildId)?.state;
      if (lastConnectionState?.status !== VoiceConnectionStatus.Connecting)
        throw new Error('Expected a completed handshake');
      connection.state = { ...lastConnectionState, status: VoiceConnectionStatus.Ready };
      expect(isVoiceReadyInChannel(connection, '8')).toBe(true);

      stateUpdate('unsolicited-move', '9');
      expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
      expect(connection.joinConfig.channelId).toBe('9');
      expect(isVoiceReadyInChannel(connection, '8')).toBe(false);
      expect(isVoiceReadyInChannel(connection, '9')).toBe(false);

      serverUpdate('unsolicited-move.example.invalid');
      const newTransport = getVoiceConnection(guildId)?.state;
      if (newTransport?.status !== VoiceConnectionStatus.Connecting)
        throw new Error('Expected a move handshake');
      expect(isVoiceReadyInChannel(connection, '9')).toBe(false);
      connection.state = { ...newTransport, status: VoiceConnectionStatus.Ready };
      expect(isVoiceReadyInChannel(connection, '9')).toBe(true);
      stateUpdate('unsolicited-move', '9');
      expect(isVoiceReadyInChannel(connection, '9')).toBe(true);
      stateUpdate('state-first-refresh', '9');
      expect(isVoiceReadyInChannel(connection, '9')).toBe(false);
      serverUpdate('state-first-refresh.example.invalid');
      const stateFirstRefresh = getVoiceConnection(guildId)?.state;
      if (stateFirstRefresh?.status !== VoiceConnectionStatus.Connecting)
        throw new Error('Expected a new same-channel session handshake');
      connection.state = { ...stateFirstRefresh, status: VoiceConnectionStatus.Ready };
      expect(isVoiceReadyInChannel(connection, '9')).toBe(true);

      serverUpdate('completed-failover.example.invalid');
      const failover = getVoiceConnection(guildId)?.state;
      if (failover?.status !== VoiceConnectionStatus.Connecting)
        throw new Error('Expected failover handshake');
      connection.state = { ...failover, status: VoiceConnectionStatus.Ready };
      const handshakes = openSocket.mock.calls.length;
      stateUpdate('later-move', '10');
      expect(openSocket).toHaveBeenCalledTimes(handshakes);
      serverUpdate('channel-ten.example.invalid');
      expect(openSocket).toHaveBeenCalledTimes(handshakes + 1);

      serverUpdate('same-channel-refresh.example.invalid');
      const refreshed = getVoiceConnection(guildId)?.state;
      if (refreshed?.status !== VoiceConnectionStatus.Connecting)
        throw new Error('Expected a server refresh handshake');
      connection.state = { ...refreshed, status: VoiceConnectionStatus.Ready };
      stateUpdate('refreshed-session', '10');
      expect(connection.state).toMatchObject({
        status: VoiceConnectionStatus.Connecting,
        networking: {
          state: {
            connectionOptions: {
              endpoint: 'same-channel-refresh.example.invalid',
              channelId: '10',
              sessionId: 'refreshed-session'
            }
          }
        }
      });

      serverUpdate('previous-channel-failover.example.invalid');
      stateUpdate('refreshed-session', '10');
      const handshakeCount = openSocket.mock.calls.length;
      const sendsBeforeMove = sendPayload.mock.calls.length;
      stateUpdate('server-first-move-session', '11');
      expect(openSocket).toHaveBeenCalledTimes(handshakeCount);
      expect(isVoiceReadyInChannel(connection, '11')).toBe(false);
      await Promise.resolve();
      expect(sendPayload).toHaveBeenCalledTimes(sendsBeforeMove + 1);
      expect(sendPayload.mock.calls.at(-1) as unknown).toEqual([
        expect.objectContaining({ d: expect.objectContaining({ channel_id: '11' }) })
      ]);
      serverUpdate('server-first-move.example.invalid');
      stateUpdate('server-first-move-session', '11');
      expect(connection.state).toMatchObject({
        status: VoiceConnectionStatus.Connecting,
        networking: {
          state: {
            connectionOptions: {
              endpoint: 'server-first-move.example.invalid',
              channelId: '11',
              sessionId: 'server-first-move-session'
            }
          }
        }
      });

      requestChannel('12');
      const sentForSuccessor = sendPayload.mock.calls.length;
      (connection as unknown as { onNetworkingClose: (code: number) => void }).onNetworkingClose(
        4006
      );
      expect(sendPayload).toHaveBeenCalledTimes(sentForSuccessor);
      serverUpdate('successor.example.invalid');
      stateUpdate('successor', '12');
      expect(connection.state).toMatchObject({
        networking: { state: { connectionOptions: { channelId: '12', sessionId: 'successor' } } }
      });

      stateUpdate('unsolicited-move', null);
      expect(getConfirmedVoiceChannelId(connection)).toBeNull();
      expect(isVoiceReadyInChannel(connection, '12')).toBe(false);
    } finally {
      openSocket.mockRestore();
      connection.destroy();
    }

    expect(destroyAdapter).toHaveBeenCalledTimes(1);
    expect(getVoiceConnection(guildId)).toBeUndefined();
  }
);
