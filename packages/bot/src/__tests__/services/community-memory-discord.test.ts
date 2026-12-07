import { expect, mock, test } from 'bun:test';
import {
  ChannelType,
  PermissionFlagsBits,
  PermissionsBitField,
  type Guild,
  type ChatInputCommandInteraction
} from 'discord.js';
import type { CommunityMemoryStore } from '../../database/community-memory';
import {
  communityRecallQuery,
  findCommunitySourceLinks,
  handleCommunityMemoryCommand
} from '../../services/community-memory-discord';

function fixture() {
  const authorized = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.ReadMessageHistory
  ]);
  const now = new Date();
  const message = {
    id: 'source',
    channelId: 'channel',
    guildId: 'guild',
    createdTimestamp: now.getTime(),
    editedTimestamp: null,
    url: 'https://discord.com/channels/guild/channel/source'
  };
  const searchSourceIds = mock(async () => [{ message_id: message.id, source_revision: now }]);
  const fetch = mock(async () => message);
  const channel = {
    type: ChannelType.GuildText,
    nsfw: false,
    messages: { fetch },
    permissionsFor: mock(() => authorized)
  };
  const guild = {
    id: 'guild',
    channels: { fetch: mock(async () => channel) },
    roles: { fetch: mock(async () => new Map([['guild', {}]])) },
    members: {
      fetch: mock(async () => ({
        permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild)
      })),
      fetchMe: mock(async () => ({}))
    }
  };
  const search = () =>
    findCommunitySourceLinks(
      { searchSourceIds },
      guild as unknown as Guild,
      'channel',
      'reader',
      'release'
    );
  return { searchSourceIds, fetch, channel, guild, message, search };
}

test('community search returns only fetched sources still visible after the lookup', async () => {
  const { search, searchSourceIds, message } = fixture();
  expect(await search()).toEqual([message.url]);
  expect(searchSourceIds).toHaveBeenCalledTimes(2);
});

test('community search avoids querying stored candidates in a restricted channel', async () => {
  const { search, searchSourceIds, fetch, channel } = fixture();
  channel.permissionsFor.mockReturnValueOnce(new PermissionsBitField());
  expect(await search()).toEqual([]);
  expect(searchSourceIds).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test('community search discards revised sources and consent revoked during lookup', async () => {
  const revised = fixture();
  revised.fetch.mockResolvedValueOnce({ ...revised.message, createdTimestamp: 1 });
  expect(await revised.search()).toEqual([]);
  const revoked = fixture();
  revoked.fetch.mockImplementationOnce(async () => {
    revoked.searchSourceIds.mockResolvedValueOnce([]);
    return revoked.message;
  });
  expect(await revoked.search()).toEqual([]);
});

test('community search rechecks channel access after the final database lookup', async () => {
  const { search, fetch, channel, searchSourceIds, message } = fixture();
  fetch.mockImplementationOnce(async () => {
    searchSourceIds.mockImplementationOnce(async () => {
      channel.permissionsFor.mockReturnValue(new PermissionsBitField());
      return [{ message_id: 'source', source_revision: new Date(message.createdTimestamp) }];
    });
    return message;
  });
  expect(await search()).toEqual([]);
});

test('chat recall requires an explicit, bounded request to this bot', () => {
  const bot = '7'.repeat(18);
  expect(communityRecallQuery(`<@!${bot}> recall: release notes`, bot)).toBe('release notes');
  expect(communityRecallQuery(`<@${bot}> Can you recall: release notes?`, bot)).toBeUndefined();
  expect(communityRecallQuery(`<@${'8'.repeat(18)}> recall: release notes`, bot)).toBeUndefined();
  expect(communityRecallQuery(`<@${bot}> recall: ${'a'.repeat(201)}`, bot)).toBeUndefined();
});

test.each([
  [null, 'automatic'],
  [false, 'manual']
] as const)(
  'selecting a public memory channel with automatic=%s uses %s mode',
  async (automatic, mode) => {
    const { guild } = fixture();
    const setChannel = mock(async () => {});
    const interaction = {
      guild,
      user: { id: 'admin' },
      inCachedGuild: () => true,
      isMessageContextMenuCommand: () => false,
      deferReply: async () => {},
      editReply: async () => {},
      options: {
        getSubcommand: () => 'channel',
        getChannel: () => ({ id: 'channel' }),
        getBoolean: (name: string) => (name === 'enabled' ? true : automatic)
      }
    } as unknown as ChatInputCommandInteraction;
    await handleCommunityMemoryCommand(
      interaction,
      { setChannel } as unknown as CommunityMemoryStore,
      () => true
    );
    expect(setChannel).toHaveBeenCalledWith('guild', 'channel', mode);
  }
);
