import {
  joinVoiceChannel,
  type DiscordGatewayAdapterLibraryMethods,
  type VoiceConnection
} from '@discordjs/voice';

export const joinSiloVoiceChannel: typeof joinVoiceChannel = options => {
  let connection: VoiceConnection | undefined;
  let lastState:
    Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceStateUpdate']>[0] | undefined;
  let serverHasEndpoint = false;
  connection = joinVoiceChannel({
    ...options,
    adapterCreator: methods =>
      options.adapterCreator({
        ...methods,
        onVoiceServerUpdate(packet) {
          serverHasEndpoint = Boolean(packet.endpoint);
          methods.onVoiceServerUpdate(packet);
        },
        onVoiceStateUpdate(packet) {
          const previous = lastState;
          lastState = packet;
          methods.onVoiceStateUpdate(packet);
          // Rebind if the server packet arrived before the current channel or session.
          if (
            serverHasEndpoint &&
            packet.channel_id &&
            (packet.channel_id !== previous?.channel_id ||
              packet.session_id !== previous.session_id)
          ) {
            connection?.configureNetworking();
          }
        }
      })
  });
  return connection;
};
