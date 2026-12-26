import { afterEach, expect, test } from 'bun:test';
import {
  ChannelType,
  Client,
  Routes,
  type GuildTextBasedChannel,
  type ResponseLike
} from 'discord.js';
import { replySourcesVisible } from '../../services/reply-visibility';

const id = (i: number) => String(10n ** 17n + BigInt(i));
const guildId = id(1);
const channelId = id(2);
const ids = Array.from({ length: 10 }, (_, i) => id(10 + i));
const packet = (messageId: string) => ({
  id: messageId,
  channel_id: channelId,
  edited_timestamp: null,
  author: { id: id(44), username: 'fixture', discriminator: '0000' },
  content: 'fixture'
});
const history = (count: number) =>
  ids.slice(0, count).map(discordMessageId => ({ guildId, channelId, discordMessageId }));

let sdk: Client;
afterEach(async () => sdk.destroy());

function fixture(
  list: () => Response,
  single = (messageId: string) => Response.json(packet(messageId))
) {
  const requests: URL[] = [];
  sdk = new Client({
    intents: [],
    rest: {
      retries: 0,
      makeRequest: async url => {
        const request = new URL(url);
        requests.push(request);
        return (request.pathname.endsWith(Routes.channelMessages(channelId))
          ? list()
          : single(request.pathname.split('/').at(-1)!)) as unknown as ResponseLike;
      }
    }
  });
  sdk.rest.setToken('offline-fixture');
  const guild = Reflect.get(sdk.guilds, '_add').call(sdk.guilds, { id: guildId, name: 'fixture' });
  const channel: GuildTextBasedChannel = Reflect.get(sdk.channels, '_add').call(
    sdk.channels,
    { id: channelId, guild_id: guildId, name: 'fixture', type: ChannelType.GuildText },
    guild
  );
  return { channel, requests };
}

for (const count of [4, 6, 8, 10]) {
  test(`checks ${count} sources in one raw request without hydrating Discord caches`, async () => {
    const rows = history(count);
    const nearby = { ...packet(id(99)), content: 'unrelated', edited_timestamp: 'yesterday' };
    const { channel, requests } = fixture(() =>
      Response.json([nearby, ...ids.slice(0, count).reverse().map(packet)])
    );
    expect(await replySourcesVisible(channel, guildId, channelId, rows)).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.searchParams.get('around')).toBe(ids[count / 2]!);
    expect(requests[0]!.searchParams.get('limit')).toBe(String(2 * count - 1));
    expect(rows).toEqual(history(count));
    expect(channel.messages.cache.size).toBe(0);
    expect(sdk.users.cache.has(nearby.author.id)).toBe(false);
  });
}

test('one turn still forces exact lookups and ignores previously visible sources', async () => {
  let missing = false;
  const { channel, requests } = fixture(
    () => Response.json([]),
    messageId =>
      missing ? Response.json({ code: 10008 }, { status: 404 }) : Response.json(packet(messageId))
  );
  expect(await replySourcesVisible(channel, guildId, channelId, history(2))).toBe(true);
  missing = true;
  expect(await replySourcesVisible(channel, guildId, channelId, history(2))).toBe(false);
  expect(requests).toHaveLength(4);
});

test('a sparse page checks every missing ID, including a missing anchor, again on each turn', async () => {
  let edited = false;
  const { channel, requests } = fixture(
    () => Response.json([packet(ids[0]!), packet(ids[1]!), packet(id(95))]),
    messageId =>
      Response.json({
        ...packet(messageId),
        edited_timestamp: edited ? '2026-01-01T00:00:00Z' : null
      })
  );
  expect(await replySourcesVisible(channel, guildId, channelId, history(4))).toBe(true);
  expect(requests.slice(1).map(request => request.pathname.split('/').at(-1))).toEqual(
    ids.slice(2, 4)
  );
  expect(channel.messages.cache.size).toBe(0);
  edited = true;
  expect(await replySourcesVisible(channel, guildId, channelId, history(4))).toBe(false);
  expect(requests).toHaveLength(6);
});

test('a deleted source cannot be restored from cache on a partial hit', async () => {
  const { channel, requests } = fixture(
    () => Response.json(ids.slice(1, 4).map(packet)),
    () => Response.json({ code: 10008 }, { status: 404 })
  );
  Reflect.get(channel.messages, '_add').call(channel.messages, packet(ids[0]!));
  expect(await replySourcesVisible(channel, guildId, channelId, history(4))).toBe(false);
  expect(requests).toHaveLength(2);
});

test('rejects bad stored scopes or IDs before requesting Discord history', async () => {
  const { channel, requests } = fixture(() => Response.json([]));
  for (const bad of [
    { guildId: id(99) },
    { channelId: id(99) },
    { discordMessageId: '' },
    { discordMessageId: ids[1]! },
    { discordMessageId: '18446744073709551616' }
  ]) {
    const rows = history(4);
    Object.assign(rows[0]!, bad);
    expect(await replySourcesVisible(channel, guildId, channelId, rows)).toBe(false);
  }
  expect(requests).toHaveLength(0);
});

const first = packet(ids[0]!);
for (const [reason, batch] of Object.entries({
  edited: [{ ...first, edited_timestamp: '2026-01-01T00:00:00Z' }],
  malformed: [{ ...first, edited_timestamp: undefined }],
  wrongChannel: [{ ...first, channel_id: id(99) }],
  wrongGuild: [{ ...first, guild_id: id(99) }],
  ambiguous: [first, first],
  missingPermission: [],
  malformedBody: {}
})) {
  test(`rejects the whole handoff without retry on ${reason}`, async () => {
    const { channel, requests } = fixture(() => Response.json(batch));
    expect(await replySourcesVisible(channel, guildId, channelId, history(4))).toBe(false);
    expect(requests).toHaveLength(1);
  });
}

test('permission denial cannot fall through to individual reads', async () => {
  const { channel, requests } = fixture(() => Response.json({ code: 50013 }, { status: 403 }));
  expect(await replySourcesVisible(channel, guildId, channelId, history(4))).toBe(false);
  expect(requests).toHaveLength(1);
});

test('a temporary server failure falls back to exact reads', async () => {
  const { channel, requests } = fixture(() => new Response(null, { status: 503 }));
  expect(await replySourcesVisible(channel, guildId, channelId, history(4))).toBe(true);
  expect(requests).toHaveLength(5);
});

for (const [reason, override] of Object.entries({
  missingEditTimestamp: { edited_timestamp: undefined },
  wrongChannel: { channel_id: id(99) },
  wrongGuild: { guild_id: id(99) },
  wrongMessage: { id: id(99) }
})) {
  test(`a cached match cannot hide ${reason} in an exact response`, async () => {
    const { channel, requests } = fixture(
      () => Response.json(ids.slice(1, 4).map(packet)),
      messageId => Response.json({ ...packet(messageId), ...override })
    );
    Reflect.get(channel.messages, '_add').call(channel.messages, packet(ids[0]!));
    expect(await replySourcesVisible(channel, guildId, channelId, history(4))).toBe(false);
    expect(requests).toHaveLength(2);
  });
}

test('exact reads never hydrate nested unrelated replies or their authors', async () => {
  const nested = { ...packet(id(88)), author: { ...first.author, id: id(89) } };
  const { channel, requests } = fixture(
    () => Response.json(ids.slice(1, 4).map(packet)),
    messageId => Response.json({ ...packet(messageId), referenced_message: nested })
  );
  expect(await replySourcesVisible(channel, guildId, channelId, history(4))).toBe(true);
  expect(requests).toHaveLength(2);
  expect(channel.messages.cache.has(nested.id)).toBe(false);
  expect(sdk.users.cache.has(nested.author.id)).toBe(false);
});
