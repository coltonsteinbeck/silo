import type { Message } from 'discord.js';
import { sanitizeDiscordMassMentions } from '../security/output-sanitizer';
import { sanitizeAssistantContextForPrompt } from './conversation-history-sanitizer';
import {
  distinctReadableNames,
  readableMentionNames,
  readableMessageAuthor,
  renderHistoricalUserMentions
} from './readable-mentions';

export interface ResolvedReplyMessage {
  messageId: string;
  userId: string;
  userName: string;
  content: string;
  imageUrls: string[];
  isBot?: boolean;
  omittedReason?: string | null;
}

export interface ResolvedReplyContext {
  chain: ResolvedReplyMessage[];
  directReplyMessageId: string | null;
  directReplyUserId: string | null;
  textContext: string;
}

function getImageUrls(message: Message<boolean>): string[] {
  return message.attachments
    .filter(att => att.contentType?.startsWith('image/') && att.size <= 20 * 1024 * 1024)
    .map(att => att.url);
}

export async function resolveReplyContext(
  message: Message<boolean>,
  maxDepth = 2,
  labelSuffix?: (userId: string) => string
): Promise<ResolvedReplyContext> {
  const references: Message<boolean>[] = [];
  let cursor: Message<boolean> = message;

  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (!cursor.reference?.messageId) {
      break;
    }

    let referenced: Message<boolean>;
    try {
      if (cursor.reference.channelId && cursor.reference.channelId !== message.channelId) break;
      referenced = await cursor.channel.messages.fetch({
        message: cursor.reference.messageId,
        force: true,
        cache: false
      });
    } catch {
      break;
    }

    if (
      !referenced ||
      referenced.id !== cursor.reference.messageId ||
      referenced.channelId !== message.channelId ||
      referenced.guildId !== message.guildId
    ) {
      break;
    }

    references.push(referenced);
    cursor = referenced;
  }

  const names = new Map<string, string | undefined>();
  for (const referenced of references) {
    for (const [id, name] of readableMentionNames(referenced.content || '', referenced)) {
      if (!names.get(id)) names.set(id, name);
    }
  }
  for (const referenced of [...references].reverse()) {
    names.set(referenced.author?.id || 'unknown', readableMessageAuthor(referenced));
  }
  const labels = distinctReadableNames(names.keys(), id => names.get(id), false, labelSuffix);
  const chain: ResolvedReplyMessage[] = references.map(referenced => {
    const isBot = Boolean(referenced.author?.bot);
    const normalizedContent = sanitizeDiscordMassMentions(
      renderHistoricalUserMentions(referenced.content || '', labels)
    )
      .replace(/\s+/g, ' ')
      .trim();
    const contextSanitization = isBot
      ? sanitizeAssistantContextForPrompt(normalizedContent)
      : { content: normalizedContent, reason: null };

    const userId = referenced.author?.id || 'unknown';
    return {
      messageId: referenced.id,
      userId,
      userName: labels.get(userId)!,
      content: contextSanitization.content,
      imageUrls: getImageUrls(referenced),
      isBot,
      omittedReason: contextSanitization.reason
    };
  });
  const directReply = chain[0] || null;
  const textContext = chain
    .map((item, index) => {
      const level = index + 1;
      const parts: string[] = [`[Reply level ${level} | user ${item.userName}]`];
      if (item.content) {
        parts.push(item.content);
      }
      if (item.imageUrls.length > 0) {
        parts.push(`[Attached images: ${item.imageUrls.length}]`);
      }
      return parts.join('\n');
    })
    .join('\n\n');

  return {
    chain,
    directReplyMessageId: directReply?.messageId || null,
    directReplyUserId: directReply?.userId || null,
    textContext
  };
}
