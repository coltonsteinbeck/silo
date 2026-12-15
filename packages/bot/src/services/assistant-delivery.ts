import { PermissionFlagsBits as Bits, type AttachmentBuilder, type Message } from 'discord.js';

// Missing cache data leaves the decision to Discord.
export function replyDenied(message: Pick<Message, 'channel' | 'guild'>, files = false): boolean {
  const me = message.guild?.members.me;
  const channel = message.channel;
  if (!me || !channel || !('permissionsFor' in channel) || typeof channel.isThread !== 'function')
    return false;
  const permissions = channel.permissionsFor(me);
  return (
    permissions?.has([
      Bits.ViewChannel,
      Bits.ReadMessageHistory,
      channel.isThread() ? Bits.SendMessagesInThreads : Bits.SendMessages,
      ...(files ? [Bits.AttachFiles] : [])
    ]) === false
  );
}

export function discordDenied(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && (error.code === 50001 || error.code === 50013)
  );
}

/** Send the approved final payload without parsing user, role, or mass mentions. */
export function deliverAssistantReply(
  message: Pick<Message, 'reply'>,
  content: string,
  files: AttachmentBuilder[] = [],
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  return message.reply({
    content: content.trim() ? content : undefined,
    files,
    allowedMentions: { repliedUser: false, parse: [] }
  });
}
