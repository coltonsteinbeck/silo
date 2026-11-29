import { joinVoiceChannel, type VoiceConnection } from '@discordjs/voice';

export const joinSiloVoiceChannel: typeof joinVoiceChannel = options => {
  let connection: VoiceConnection | undefined;
  let waitingForStatePacket = false;
  connection = joinVoiceChannel({
    ...options,
    adapterCreator: methods =>
      options.adapterCreator({
        ...methods,
        onVoiceServerUpdate(packet) {
          const previous = connection?.state;
          methods.onVoiceServerUpdate(packet);
          waitingForStatePacket = Boolean(packet.endpoint) && previous === connection?.state;
        },
        onVoiceStateUpdate(packet) {
          methods.onVoiceStateUpdate(packet);
          // Backport discordjs/discord.js#11581 until the stable voice package includes it.
          if (packet.channel_id && waitingForStatePacket && connection) {
            waitingForStatePacket = false;
            connection.configureNetworking();
          }
        }
      })
  });
  return connection;
};
