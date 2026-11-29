import type { Message } from 'discord.js';

const USER_MENTION = /<@!?(\d{15,22})>/g;

export function readableName(value: string | null | undefined): string {
  const name = Array.from(
    (value || '')
      .replace(/[\p{C}<>@`"'{}#*\u005b-\u005d]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  )
    .slice(0, 64)
    .join('')
    .trim();
  return name || 'someone';
}

export function conversationSpeakerLabels(
  messages: readonly { role: string; userId: string }[],
  resolveName: (userId: string) => string | null | undefined
): Map<string, string> {
  const labels = new Map<string, string>();
  const nameCounts = new Map<string, number>();
  for (const { role, userId } of messages) {
    if (role !== 'user' || labels.has(userId)) continue;
    const name = readableName(resolveName(userId));
    const key = name.toLowerCase();
    labels.set(userId, name);
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  let speaker = 0;
  for (const [userId, name] of labels) {
    if (name === 'someone' || (nameCounts.get(name.toLowerCase()) ?? 0) > 1) {
      labels.set(userId, `${name} #${++speaker}`);
    }
  }
  return labels;
}

/** Render only Discord-resolved user mentions; keep IDs in message metadata. */
export function renderReadableUserMentions(
  content: string,
  message?: Pick<Message<boolean>, 'mentions'>
): string {
  return content.replace(USER_MENTION, (_mention, userId: string) => {
    const member = message?.mentions?.members?.get(userId);
    const user = message?.mentions?.users?.get(userId);
    const name = readableName(member?.displayName || user?.username);
    return `user “${name}”`;
  });
}

export function readableMessageAuthor(
  message: Pick<Message<boolean>, 'member' | 'author'>
): string {
  return readableName(message.member?.displayName || message.author?.username);
}
