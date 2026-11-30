import { GatewayOpcodes } from 'discord.js';
import {
  getVoiceConnection,
  joinVoiceChannel,
  VoiceConnectionStatus,
  type DiscordGatewayAdapterLibraryMethods,
  type VoiceConnection
} from '@discordjs/voice';

type ServerPacket = Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceServerUpdate']>[0];
type StatePacket = Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceStateUpdate']>[0];

interface VoiceTransition {
  channelId: string | null;
  confirmedChannelId: string | null;
  explicitJoin?: string;
}

const transitions = new WeakMap<VoiceConnection, VoiceTransition>();

export function isVoiceReadyInChannel(connection: VoiceConnection, channelId: string): boolean {
  const state = connection.state;
  if (
    state.status !== VoiceConnectionStatus.Ready ||
    connection.joinConfig.channelId !== channelId
  ) {
    return false;
  }
  const transition = transitions.get(connection);
  if (transition && (transition.channelId || transition.confirmedChannelId !== channelId)) {
    return false;
  }

  // A voice state packet updates joinConfig before the matching transport exists.
  const networking = state.networking?.state;
  if (!networking) return !transition;
  return 'connectionOptions' in networking && networking.connectionOptions.channelId === channelId;
}

export const joinSiloVoiceChannel: typeof joinVoiceChannel = options => {
  const existing = getVoiceConnection(options.guildId, options.group);
  const active = existing && transitions.get(existing);
  if (existing && active && existing.state.status !== VoiceConnectionStatus.Destroyed) {
    active.explicitJoin = options.channelId;
    try {
      return joinVoiceChannel(options);
    } finally {
      active.explicitJoin = undefined;
    }
  }

  let connection: VoiceConnection | undefined;
  let lastState: StatePacket | undefined;
  let stateAwaitingServer = false;
  let serverAwaitingState: { packet: ServerPacket; establishedChannelId?: string } | undefined;
  let transitionServer: ServerPacket | undefined;
  let outboundChannel: string | null | undefined;
  let transitionStateReceived = false;
  const transition: VoiceTransition = {
    channelId: null,
    confirmedChannelId: null
  };
  let createdAdapter = false;
  connection = joinVoiceChannel({
    ...options,
    adapterCreator: methods => {
      createdAdapter = true;
      const adapter = options.adapterCreator({
        ...methods,
        onVoiceServerUpdate(packet) {
          if (transition.channelId && !transitionStateReceived) {
            transitionServer = packet.endpoint ? packet : undefined;
            if (packet.endpoint) return;
          }
          if (transition.channelId && packet.endpoint) transition.channelId = null;
          serverAwaitingState = packet.endpoint && !stateAwaitingServer ? { packet } : undefined;
          if (packet.endpoint) stateAwaitingServer = false;
          methods.onVoiceServerUpdate(packet);
        },
        onVoiceStateUpdate(packet) {
          if (
            transition.channelId &&
            packet.channel_id &&
            packet.channel_id !== transition.channelId
          ) {
            return;
          }
          const previous = lastState;
          lastState = packet;
          transition.confirmedChannelId = packet.channel_id;
          methods.onVoiceStateUpdate(packet);
          if (!packet.channel_id) {
            transitionStateReceived = false;
            transitionServer = undefined;
            stateAwaitingServer = false;
            serverAwaitingState = undefined;
            return;
          }
          if (transition.channelId) {
            transitionStateReceived = true;
            stateAwaitingServer = true;
            if (transitionServer) {
              transition.channelId = null;
              stateAwaitingServer = false;
              methods.onVoiceServerUpdate(transitionServer);
              transitionServer = undefined;
            }
            return;
          }
          if (
            packet.channel_id === previous?.channel_id &&
            packet.session_id === previous.session_id
          ) {
            if (serverAwaitingState) serverAwaitingState.establishedChannelId = packet.channel_id;
            return;
          }

          // A server-only failover may become ready before a same-channel session refresh.
          // Once established, its packet must not be reused for a different channel.
          const serverMatches =
            serverAwaitingState &&
            (!serverAwaitingState.establishedChannelId ||
              serverAwaitingState.establishedChannelId === packet.channel_id);
          stateAwaitingServer = !serverMatches;
          serverAwaitingState = undefined;
          if (serverMatches) connection?.configureNetworking();
        }
      });
      return {
        ...adapter,
        sendPayload(payload) {
          if (
            payload.op === GatewayOpcodes.VoiceStateUpdate &&
            payload.d.channel_id &&
            transition.channelId &&
            payload.d.channel_id !== transition.channelId &&
            payload.d.channel_id !== transition.explicitJoin
          ) {
            // A transport can retry its original channel while a new join is pending.
            return true;
          }
          if (
            payload.op === GatewayOpcodes.VoiceStateUpdate &&
            (payload.d.channel_id !== outboundChannel ||
              (payload.d.channel_id !== null &&
                connection?.state.status === VoiceConnectionStatus.Disconnected) ||
              (!transition.channelId &&
                (payload.d.channel_id !== lastState?.channel_id ||
                  (payload.d.channel_id !== null &&
                    connection?.state.status !== VoiceConnectionStatus.Ready))))
          ) {
            outboundChannel = payload.d.channel_id;
            transition.channelId = outboundChannel ?? null;
            transitionStateReceived = false;
            transitionServer = undefined;
            stateAwaitingServer = false;
            serverAwaitingState = undefined;
          }
          return adapter.sendPayload(payload);
        }
      };
    }
  });
  if (createdAdapter) {
    transitions.set(connection, transition);
    connection.on('stateChange', (_previous, current) => {
      if (
        !serverAwaitingState ||
        !lastState?.channel_id ||
        current.status !== VoiceConnectionStatus.Ready
      )
        return;
      const networking = current.networking.state;
      if (
        'connectionOptions' in networking &&
        networking.connectionOptions.token === serverAwaitingState.packet.token &&
        networking.connectionOptions.endpoint === serverAwaitingState.packet.endpoint &&
        networking.connectionOptions.channelId === lastState.channel_id &&
        networking.connectionOptions.sessionId === lastState.session_id
      ) {
        serverAwaitingState.establishedChannelId = lastState.channel_id;
      }
    });
  }
  return connection;
};
