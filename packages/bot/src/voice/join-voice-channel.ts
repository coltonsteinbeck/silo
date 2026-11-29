import {
  joinVoiceChannel,
  type DiscordGatewayAdapterLibraryMethods,
  type VoiceConnection
} from '@discordjs/voice';

export const joinSiloVoiceChannel: typeof joinVoiceChannel = options => {
  let connection: VoiceConnection | undefined;
  let lastState:
    Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceStateUpdate']>[0] | undefined;
  let stateAwaitingServer = false;
  let serverAwaitingState = false;
  connection = joinVoiceChannel({
    ...options,
    adapterCreator: methods =>
      options.adapterCreator({
        ...methods,
        onVoiceServerUpdate(packet) {
          serverAwaitingState = Boolean(packet.endpoint) && !stateAwaitingServer;
          if (packet.endpoint) stateAwaitingServer = false;
          methods.onVoiceServerUpdate(packet);
        },
        onVoiceStateUpdate(packet) {
          const previous = lastState;
          lastState = packet;
          methods.onVoiceStateUpdate(packet);
          if (!packet.channel_id) {
            stateAwaitingServer = false;
            serverAwaitingState = false;
            return;
          }
          if (
            packet.channel_id === previous?.channel_id &&
            packet.session_id === previous.session_id
          )
            return;

          // Consume each pair once. A state-first move waits for a new server packet.
          if (serverAwaitingState) connection?.configureNetworking();
          stateAwaitingServer = !serverAwaitingState;
          serverAwaitingState = false;
        }
      })
  });
  return connection;
};
