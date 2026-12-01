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
  confirmedState?: Pick<StatePacket, 'channel_id' | 'session_id'>;
  explicitJoin?: string;
}

const transitions = new WeakMap<VoiceConnection, VoiceTransition>();

export function getConfirmedVoiceChannelId(connection: VoiceConnection): string | null {
  const transition = transitions.get(connection);
  return transition
    ? (transition.confirmedState?.channel_id ?? null)
    : connection.joinConfig.channelId;
}

export function isVoiceReadyInChannel(connection: VoiceConnection, channelId: string): boolean {
  const state = connection.state;
  if (
    state.status !== VoiceConnectionStatus.Ready ||
    connection.joinConfig.channelId !== channelId
  ) {
    return false;
  }
  const transition = transitions.get(connection);
  if (transition && (transition.channelId || transition.confirmedState?.channel_id !== channelId)) {
    return false;
  }

  // A voice state packet updates joinConfig before the matching transport exists.
  const networking = state.networking?.state;
  if (!networking) return !transition;
  return (
    'connectionOptions' in networking &&
    networking.connectionOptions.channelId === channelId &&
    (!transition ||
      networking.connectionOptions.sessionId === transition.confirmedState?.session_id)
  );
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
  let stateAwaitingServer = false;
  let serverAwaitingChannel: string | undefined;
  let transitionServer: ServerPacket | undefined;
  let outboundChannel: string | null | undefined;
  let transitionStateReceived = false;
  const transition: VoiceTransition = { channelId: null };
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
          // Once forwarded, the packet can refresh only the channel associated with that transport.
          serverAwaitingChannel =
            packet.endpoint && !stateAwaitingServer
              ? (transition.confirmedState?.channel_id ?? undefined)
              : undefined;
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
          const previous = transition.confirmedState;
          transition.confirmedState = packet;
          methods.onVoiceStateUpdate(packet);
          if (!packet.channel_id) {
            transitionStateReceived = false;
            transitionServer = undefined;
            stateAwaitingServer = false;
            serverAwaitingChannel = undefined;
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
            return;
          }

          // A same-channel session refresh may arrive after forwarding the server packet.
          const serverMatches = serverAwaitingChannel === packet.channel_id;
          const conflictingServer = serverAwaitingChannel !== undefined && !serverMatches;
          stateAwaitingServer = !serverMatches;
          serverAwaitingChannel = undefined;
          if (serverMatches) {
            connection?.configureNetworking();
          } else if (conflictingServer) {
            const channelId = packet.channel_id;
            // The forwarded packet has no channel ID. Give an already queued server
            // update a chance to arrive, then request a fresh handshake in the confirmed channel.
            queueMicrotask(() => {
              if (
                connection &&
                stateAwaitingServer &&
                !transition.channelId &&
                transition.confirmedState?.channel_id === channelId &&
                transition.confirmedState.session_id === packet.session_id
              ) {
                const { selfDeaf, selfMute } = connection.joinConfig;
                connection.rejoin({ channelId, selfDeaf, selfMute });
              }
            });
          }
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
                (payload.d.channel_id !== transition.confirmedState?.channel_id ||
                  (payload.d.channel_id !== null &&
                    connection?.state.status !== VoiceConnectionStatus.Ready))))
          ) {
            outboundChannel = payload.d.channel_id;
            transition.channelId = outboundChannel ?? null;
            transitionStateReceived = false;
            transitionServer = undefined;
            stateAwaitingServer = false;
            serverAwaitingChannel = undefined;
          }
          return adapter.sendPayload(payload);
        }
      };
    }
  });
  if (createdAdapter) transitions.set(connection, transition);
  return connection;
};
