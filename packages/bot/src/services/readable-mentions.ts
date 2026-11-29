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
  messages: readonly { role: string; userId: string; content?: string }[],
  resolveName: (userId: string) => string | null | undefined
): Map<string, string> {
  const ids = new Set<string>();
  for (const { role, userId, content } of messages) {
    if (role !== 'user') continue;
    ids.add(userId);
    for (const [, mentionedId] of (content ?? '').matchAll(USER_MENTION)) ids.add(mentionedId!);
  }
  return distinctReadableNames(ids, resolveName, true);
}

export function distinctReadableNames(
  userIds: Iterable<string>,
  resolveName: (userId: string) => string | null | undefined,
  labelUnknown = false
): Map<string, string> {
  const labels = new Map<string, string>();
  const nameCounts = new Map<string, number>();
  for (const id of new Set(userIds)) {
    const name = readableName(resolveName(id));
    const key = name.toLowerCase();
    labels.set(id, name);
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  let speaker = 0;
  for (const userId of [...labels.keys()].sort()) {
    const name = labels.get(userId)!;
    if ((labelUnknown && name === 'someone') || (nameCounts.get(name.toLowerCase()) ?? 0) > 1) {
      labels.set(userId, `${name} #${++speaker}`);
    }
  }
  return labels;
}

export function renderHistoricalUserMentions(
  content: string,
  labels: ReadonlyMap<string, string>
): string {
  return content.replace(
    USER_MENTION,
    (_mention, userId: string) => `user “${labels.get(userId) ?? 'someone'}”`
  );
}

/** Render only Discord-resolved user mentions; keep IDs in message metadata. */
export function renderReadableUserMentions(
  content: string,
  message?: Pick<Message<boolean>, 'mentions'>
): string {
  const names = readableMentionNames(content, message);
  return renderHistoricalUserMentions(
    content,
    distinctReadableNames(names.keys(), id => names.get(id))
  );
}

export function readableMentionNames(
  content: string,
  message?: Pick<Message<boolean>, 'mentions'>
): Map<string, string | undefined> {
  const names = new Map<string, string | undefined>();
  for (const [, userId] of content.matchAll(USER_MENTION)) {
    if (!userId || names.has(userId)) continue;
    const member = message?.mentions?.members?.get(userId);
    const user = message?.mentions?.users?.get(userId);
    names.set(userId, member?.displayName || user?.username);
  }
  return names;
}

export function readableMessageAuthor(
  message: Pick<Message<boolean>, 'member' | 'author'>
): string {
  return readableName(message.member?.displayName || message.author?.username);
}
