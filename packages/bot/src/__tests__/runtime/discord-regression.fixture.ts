import { strict as assert } from 'node:assert';
import type { EventEmitter } from 'node:events';
import { access } from 'node:fs/promises';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import type { AnalyticsEvent, TextGenerationResponse } from '@silo/core';
import type * as Discord from 'discord.js';

export const unrelatedMessage = 'UNRELATED_MESSAGE_OUTSIDE_CHAIN';

export function syntheticDiscordId(sequence: number): string {
  return (10n ** 17n + BigInt(sequence)).toString();
}

type Replies = Array<{ content?: string; flags?: number; allowedMentions?: unknown }>;

export async function runDiscordRegression({
  discord,
  SdkClient,
  appClient,
  appId,
  guildId,
  calls,
  claims,
  persisted,
  deletedTurns,
  previousRows,
  modelInputs,
  nextTextResponses,
  analyticsEvents,
  quotaAccuracy,
  commandWrites,
  editedHandoff,
  searchEnabled,
  managedMode,
  disableModeration
}: {
  discord: typeof Discord;
  SdkClient: typeof Discord.Client;
  appClient: EventEmitter;
  appId: string;
  guildId: string;
  calls: string[];
  claims: Set<string>;
  persisted: unknown[];
  deletedTurns: unknown[];
  previousRows: Array<Record<string, unknown>>;
  modelInputs: unknown[];
  nextTextResponses: Array<TextGenerationResponse | Error>;
  analyticsEvents: Array<Omit<AnalyticsEvent, 'id' | 'createdAt'>>;
  quotaAccuracy: unknown[][];
  commandWrites: Array<{ route: string; body: Array<{ name: string; type: number }> }>;
  editedHandoff: boolean;
  searchEnabled: boolean;
  managedMode: boolean;
  disableModeration: () => void;
}) {
  const suites = {
    admin: ['admin', 'admin-patch-notes'],
    analytics: ['analytics'],
    config: ['config'],
    digest: ['digest'],
    draw: ['draw'],
    feedback: ['feedback'],
    help: ['help'],
    'memory-clear': ['memory'],
    'memory-view': ['memory'],
    mod: ['mod'],
    radio: ['radio'],
    search: ['search'],
    'server-memory-set': ['memory'],
    speak: ['speak'],
    stopspeaking: ['speak', 'index'],
    thread: ['thread'],
    'user-memory-set': ['memory', 'user-memory-set.sentiment'],
    video: ['video']
  };
  assert.equal(commandWrites.length, 1, 'expected one test-guild registration and no global write');
  const write = commandWrites[0];
  assert(write);
  assert.equal(write.route, discord.Routes.applicationGuildCommands(appId, guildId));
  const expected = Object.keys(suites).filter(name => searchEnabled || name !== 'search');
  expected.push('community-memory');
  const contextCommands = write.body.filter(
    command => command.type !== discord.ApplicationCommandType.ChatInput
  );
  assert.deepEqual(
    contextCommands.map(({ name, type }) => ({ name, type })),
    [{ name: 'Save to community memory', type: discord.ApplicationCommandType.Message }]
  );
  assert.deepEqual(
    write.body
      .filter(command => command.type === discord.ApplicationCommandType.ChatInput)
      .map(command => command.name)
      .sort(),
    expected.sort()
  );
  for (const file of new Set(Object.values(suites).flat())) {
    await access(new URL(`../commands/${file}.test.ts`, import.meta.url));
  }

  assert.deepEqual(
    appClient.eventNames().sort(),
    [
      discord.Events.Error,
      discord.Events.GuildCreate,
      discord.Events.GuildDelete,
      discord.Events.InteractionCreate,
      discord.Events.MessageBulkDelete,
      discord.Events.MessageCreate,
      discord.Events.MessageDelete,
      discord.Events.MessageReactionAdd,
      discord.Events.MessageUpdate,
      discord.Events.VoiceStateUpdate
    ].sort(),
    'update the regression scenarios when the running app changes its Discord listeners'
  );

  const [onInteraction] = appClient.listeners(discord.Events.InteractionCreate);
  const [onMessage] = appClient.listeners(discord.Events.MessageCreate);
  assert(onInteraction && onMessage, 'production Discord listeners must be registered');
  const channelId = syntheticDiscordId(3);
  const memberId = syntheticDiscordId(4);
  const adminId = syntheticDiscordId(5);
  const aliceId = syntheticDiscordId(6);

  const { spyOn } = await import('bun:test');
  const { guildManager } = await import('../../security');
  const admission = spyOn(guildManager, 'admitsGuild').mockResolvedValue(false);
  const promotion = spyOn(guildManager, 'acceptWaitlistPromotion').mockResolvedValue(true);
  try {
    const edit = { id: syntheticDiscordId(7), guildId, channelId };
    const start = calls.length;
    const leaseChecks = () => calls.slice(start).filter(call => call === 'leader-lease-verify');
    appClient.emit(discord.Events.MessageUpdate, null, { ...edit, author: { bot: true } });
    await yieldToEvents();
    assert.equal(leaseChecks().length, 0, 'known bot edits should skip lease verification');
    assert.equal(admission.mock.calls.length, 0, 'known bot edits should skip guild admission');

    appClient.emit(discord.Events.MessageUpdate, null, { ...edit, partial: true, author: null });
    appClient.emit(discord.Events.MessageUpdate, null, { ...edit, author: { bot: false } });
    await yieldToEvents();
    assert.equal(leaseChecks().length, 2);
    assert.deepEqual(admission.mock.calls, [[guildId], [guildId]]);
    admission.mockClear();

    await onMessage({
      guildId,
      author: { bot: false },
      get content() {
        throw new Error('waitlisted message reached content processing');
      }
    });
    await onInteraction({
      guildId,
      isButton: () => false,
      type: discord.InteractionType.ApplicationCommand,
      commandType: discord.ApplicationCommandType.ChatInput,
      commandName: 'draw',
      isChatInputCommand: () => true,
      get options() {
        throw new Error('waitlisted generation command reached dispatch');
      }
    });
    assert.deepEqual(admission.mock.calls, [[guildId], [guildId, { reactivateInactive: true }]]);
    const { CommunityMemoryStore } = await import('../../database/community-memory');
    const consent = spyOn(CommunityMemoryStore.prototype, 'setConsent').mockResolvedValue(
      undefined
    );
    try {
      for (const enabled of [true, false]) {
        const replies: Replies = [];
        await onInteraction({
          guildId,
          guild: { id: guildId },
          inCachedGuild: () => true,
          user: { id: memberId },
          isButton: () => false,
          isChatInputCommand: () => true,
          isMessageContextMenuCommand: () => false,
          commandName: 'community-memory',
          options: { getSubcommand: () => 'consent', getBoolean: () => enabled },
          deferReply: async (payload: Replies[number]) => replies.push(payload),
          editReply: async (payload: Replies[number]) => replies.push(payload)
        });
        assert.equal(replies.length, enabled ? 0 : 2);
      }
      assert.deepEqual(consent.mock.calls, [[guildId, memberId, false]]);
    } finally {
      consent.mockRestore();
    }
    for (const [userId, admin, accepted] of [
      [memberId, false, false],
      [adminId, true, true],
      [aliceId, false, true]
    ] as const) {
      const replies: Replies = [];
      await onInteraction({
        id: userId,
        guildId,
        channelId,
        guild: { ownerId: aliceId },
        user: { id: userId },
        memberPermissions: new discord.PermissionsBitField(
          admin ? discord.PermissionFlagsBits.Administrator : 0n
        ),
        customId: 'waitlist_activate',
        isButton: () => true,
        isModalSubmit: () => false,
        isChatInputCommand: () => false,
        isMessageContextMenuCommand: () => false,
        reply: async (reply: Replies[number]) => replies.push(reply)
      });
      assert.equal(replies.length, 1);
      if (accepted) assert.match(replies[0]?.content ?? '', /Activated/);
      else {
        assert.equal(promotion.mock.calls.length, 0);
        assert.equal(replies[0]?.flags, discord.MessageFlags.Ephemeral);
      }
    }
    assert.deepEqual(promotion.mock.calls, [[guildId], [guildId]]);
  } finally {
    promotion.mockRestore();
    admission.mockRestore();
  }

  for (const [userId, isAdmin] of [
    [memberId, false],
    [adminId, true]
  ] as const) {
    const member = Object.create(discord.GuildMember.prototype);
    Object.defineProperty(member, 'permissions', {
      value: new discord.PermissionsBitField(
        isAdmin ? discord.PermissionFlagsBits.Administrator : 0n
      )
    });
    const replies: Replies = [];
    const deferred: Replies = [];
    await onInteraction({
      id: userId,
      guildId,
      channelId,
      user: { id: userId },
      member,
      commandName: 'admin',
      options: { getSubcommand: () => 'patch-notes-status' },
      isChatInputCommand: () => true,
      isModalSubmit: () => false,
      isButton: () => false,
      reply: async (payload: Replies[number]) => replies.push(payload),
      deferReply: async (payload: Replies[number]) => deferred.push(payload),
      editReply: async (payload: Replies[number]) => replies.push(payload)
    });
    const ephemeral = { flags: discord.MessageFlags.Ephemeral };
    if (isAdmin) {
      assert.deepEqual(deferred, [ephemeral]);
      assert.deepEqual(replies, [
        { content: 'No patch-note webhook configured.', allowedMentions: { parse: [] } }
      ]);
    } else {
      assert.deepEqual(deferred, [ephemeral]);
      assert.deepEqual(replies, [{ content: 'You need admin permissions to use this command.' }]);
    }
  }
  assert.equal(calls.filter(call => call === 'patch-notes-status-read').length, 1);

  for (const [sequence, loseResponse, isPrivate] of [
    [90, false, true],
    [91, true, true],
    [93, false, false]
  ] as const) {
    const userId = syntheticDiscordId(sequence);
    const responses: Array<{ method: string; payload: unknown }> = [];
    const beforeEvents = analyticsEvents.length;
    const request = {
      id: userId,
      guildId,
      channelId,
      user: { id: userId },
      commandName: 'memory-clear',
      deferred: false,
      replied: false,
      ephemeral: false,
      isChatInputCommand: () => true,
      isMessageContextMenuCommand: () => false,
      isModalSubmit: () => false,
      isButton: () => false,
      options: {
        getString: (name: string) =>
          ({ scope: 'user', type: 'preference', id: null })[name as 'scope' | 'type' | 'id']
      },
      deferReply: async (payload: unknown) => {
        responses.push({ method: 'defer', payload });
        request.deferred = true;
        request.ephemeral = isPrivate;
      },
      editReply: async (payload: unknown) => {
        responses.push({ method: 'edit', payload });
        if (loseResponse) throw new Error('synthetic reply failure');
      },
      followUp: async (payload: unknown) => {
        responses.push({ method: 'followUp', payload });
      }
    };
    await onInteraction(request);
    assert.deepEqual(responses[0], {
      method: 'defer',
      payload: { flags: discord.MessageFlags.Ephemeral }
    });
    if (loseResponse) {
      assert.deepEqual(
        responses.map(response => response.method),
        ['defer', 'edit', 'followUp']
      );
      assert.deepEqual(responses[2]?.payload, {
        content: 'An error occurred while executing this command.',
        flags: discord.MessageFlags.Ephemeral,
        allowedMentions: { parse: [] }
      });
    } else if (isPrivate) {
      assert.deepEqual(responses, [
        responses[0],
        {
          method: 'edit',
          payload: {
            content: 'Could not confirm whether memories were cleared. Check before retrying.',
            allowedMentions: { parse: [] }
          }
        }
      ]);
    } else {
      assert.deepEqual(
        responses.map(response => response.method),
        ['defer', 'followUp']
      );
      assert.deepEqual(responses[1]?.payload, {
        content: 'An error occurred while executing this command.',
        flags: discord.MessageFlags.Ephemeral,
        allowedMentions: { parse: [] }
      });
    }
    assert.equal(calls.filter(call => call === `memory-clear-${userId}-preference`).length, 1);
    const events = analyticsEvents
      .slice(beforeEvents)
      .filter(event => event.eventType === 'command_used');
    assert.equal(events.length, 1);
    assert.equal(events[0]?.success, false);
  }

  const { MemoryClearOutcomeUnknown } = await import('../../commands/memory/clear');
  for (const [sequence, failure] of [
    [92, new Error('synthetic unrelated failure')],
    [94, new MemoryClearOutcomeUnknown()]
  ] as const) {
    const userId = syntheticDiscordId(sequence);
    const replies: Replies = [];
    await onInteraction({
      id: userId,
      guildId,
      channelId,
      user: { id: userId },
      commandName: 'feedback',
      isChatInputCommand: () => true,
      isMessageContextMenuCommand: () => false,
      isModalSubmit: () => false,
      isButton: () => false,
      options: {
        getString: () => {
          throw failure;
        }
      },
      reply: async (payload: Replies[number]) => replies.push(payload)
    });
    assert.deepEqual(replies, [
      {
        content: 'An error occurred while executing this command.',
        flags: discord.MessageFlags.Ephemeral,
        allowedMentions: { parse: [] }
      }
    ]);
  }

  for (const [sequence, userId, enabled] of [
    [83, memberId, true],
    [84, adminId, true],
    [85, adminId, false]
  ] as const) {
    const member = Object.create(discord.GuildMember.prototype);
    Object.defineProperty(member, 'permissions', {
      value: new discord.PermissionsBitField(
        userId === adminId ? discord.PermissionFlagsBits.Administrator : 0n
      )
    });
    const replies: Replies = [];
    const deferred: Replies = [];
    await onInteraction({
      id: syntheticDiscordId(sequence),
      guildId,
      channelId,
      member,
      user: { id: userId },
      commandName: 'config',
      options: { getSubcommand: () => 'auto-thread', getBoolean: () => enabled },
      isChatInputCommand: () => true,
      isModalSubmit: () => false,
      isButton: () => false,
      deferReply: async (value: Replies[number]) => deferred.push(value),
      editReply: async (value: Replies[number]) => replies.push(value)
    });
    assert.deepEqual(deferred, [{ flags: discord.MessageFlags.Ephemeral }]);
    assert.deepEqual(replies, [
      {
        content:
          userId === adminId
            ? `✅ Automatic threads ${enabled ? 'enabled' : 'disabled'}`
            : 'You need admin permissions to use this command.'
      }
    ]);
  }
  assert.deepEqual(
    calls.filter(call => call.startsWith('auto-thread-set-') || call === 'config-audited'),
    ['auto-thread-set-true', 'config-audited', 'auto-thread-set-false', 'config-audited']
  );

  for (const [sequence, content, confirmation] of [
    [81, 'synthetic failure', 'We could not confirm whether your feedback was saved.'],
    [82, 'synthetic recovery', 'Thank you for your Bug Report!']
  ] as const) {
    const deferred: unknown[] = [];
    const edits: string[] = [];
    await onInteraction({
      id: syntheticDiscordId(sequence),
      guildId,
      channelId,
      user: { id: memberId, username: 'fixture' },
      customId: 'feedback_modal_bug',
      isChatInputCommand: () => false,
      isButton: () => false,
      isMessageContextMenuCommand: () => false,
      isModalSubmit: () => true,
      fields: { getTextInputValue: (key: string) => (key === 'feedback_content' ? content : '') },
      deferReply: async (value: unknown) => deferred.push(value),
      editReply: async (value: { content: string }) => edits.push(value.content)
    });
    assert.deepEqual(deferred, [{ ephemeral: true }]);
    assert.equal(edits.length, 1);
    assert(edits[0]?.startsWith(confirmation));
  }
  assert.equal(calls.filter(call => call === 'feedback-save').length, 2);
  assert.equal(calls.filter(call => call === 'feedback-saved').length, 1);

  const helpReplies: Array<Replies[number] & { embeds: Discord.APIEmbed[] }> = [];
  await onInteraction({
    id: syntheticDiscordId(11),
    guildId,
    channelId,
    user: { id: memberId },
    commandName: 'help',
    isChatInputCommand: () => true,
    isModalSubmit: () => false,
    isButton: () => false,
    reply: async (payload: (typeof helpReplies)[number]) => helpReplies.push(payload)
  });
  assert.equal(helpReplies.length, 1);
  assert.equal(helpReplies[0]?.flags, discord.MessageFlags.Ephemeral);
  const fields = helpReplies[0]?.embeds[0]?.fields;
  assert(fields);
  assert.deepEqual(
    fields.map(f => f.name).sort(),
    write.body
      .map(command =>
        command.type === discord.ApplicationCommandType.Message ? command.name : '/' + command.name
      )
      .sort()
  );
  assert(fields.find(f => f.name === '/community-memory')?.value.includes('enroll-all'));

  const sdk = new SdkClient({
    intents: [discord.GatewayIntentBits.Guilds, discord.GatewayIntentBits.GuildMessages]
  });
  try {
    const bot = { id: appId, username: 'FixtureBot', discriminator: '0000', bot: true };
    const alice = { id: aliceId, username: 'Alice', discriminator: '0000', bot: false };
    const speaker = { id: memberId, username: 'Speaker', discriminator: '0000', bot: false };
    Reflect.set(sdk, 'user', Reflect.get(sdk.users, '_add').call(sdk.users, bot));
    const guild = Reflect.get(sdk.guilds, '_add').call(sdk.guilds, {
      id: guildId,
      name: 'Fixture Guild'
    });
    for (const user of [speaker, alice]) {
      Reflect.get(guild.members, '_add').call(guild.members, { user, roles: [] });
    }
    Reflect.get(sdk.channels, '_add').call(
      sdk.channels,
      { id: channelId, guild_id: guildId, name: 'fixture', type: discord.ChannelType.GuildText },
      guild
    );
    const sdkIngress = Reflect.get(sdk, 'actions').MessageCreate;
    const responses: Replies = [];
    let loseAck = false;
    const events: Discord.Message[] = [];
    const pending: Promise<unknown>[] = [];
    sdk.on(discord.Events.MessageCreate, message => {
      events.push(message);
      Object.defineProperty(message, 'reply', {
        value: async (reply: Replies[number]) => {
          responses.push(reply);
          if (loseAck) throw new Error('Acknowledgement lost after acceptance');
          return { id: 'fixture-reply', createdTimestamp: message.createdTimestamp };
        }
      });
      Object.defineProperty(message.channel, 'sendTyping', {
        configurable: true,
        value: async () => {}
      });
      pending.push(onMessage(message));
    });
    const packet = {
      id: syntheticDiscordId(7),
      guild_id: guildId,
      channel_id: channelId,
      type: 0,
      content: `<@${appId}> Explain how a bicycle chain works to <@${aliceId}>.`,
      author: speaker,
      mentions: [bot, alice],
      mention_roles: [],
      attachments: [],
      embeds: [],
      timestamp: '2026-01-01T00:00:00.000Z',
      edited_timestamp: null,
      pinned: false,
      tts: false,
      mention_everyone: false
    };
    if (process.argv[2] === 'regression-delivery') {
      Reflect.get(guild.members, '_add').call(guild.members, { user: bot, roles: [] });
      const channel = sdk.channels.cache.get(channelId);
      assert(channel);
      const permissions = new discord.PermissionsBitField([
        discord.PermissionFlagsBits.ViewChannel,
        discord.PermissionFlagsBits.SendMessages,
        discord.PermissionFlagsBits.ReadMessageHistory
      ]);
      Object.defineProperty(channel, 'permissionsFor', { value: () => permissions });
      sdkIngress.handle(packet);
      await Promise.all(pending);
      loseAck = true;
      sdkIngress.handle({
        ...packet,
        id: syntheticDiscordId(8),
        content: `<@${appId}> Draw an image of a bicycle.`
      });
      await Promise.all(pending);
      loseAck = false;
      permissions.remove(discord.PermissionFlagsBits.SendMessages);
      sdkIngress.handle({ ...packet, id: syntheticDiscordId(9) });
      await Promise.all(pending);
      assert.deepEqual(
        responses.map(r => r.content),
        [
          'Sorry, I encountered an error processing your request.',
          'I need permission to attach files in this channel.'
        ]
      );
      assert.equal(modelInputs.length, 0);
      return;
    }
    sdkIngress.handle(packet);
    sdkIngress.handle(packet);
    await Promise.all(pending);
    assert.equal(events.length, 1, 'Discord.js must hydrate a replayed packet only once');
    const firstEvent = events[0];
    assert(firstEvent);
    await onMessage(firstEvent);
    assert.equal(claims.size, 1);
    assert.equal(modelInputs.length, 1, 'app admission must prevent duplicate generation');
    assert.match(JSON.stringify(modelInputs[0]), /Alice/);
    assert(
      !JSON.stringify(modelInputs[0]).includes(aliceId),
      'a Discord ID leaked into model text'
    );
    assert.equal(responses.length, 1);
    const firstResponse = responses[0];
    assert(firstResponse);
    assert.deepEqual(firstResponse.allowedMentions, { repliedUser: false, parse: [] });
    assert.equal(firstResponse.content, 'The chain transfers power.');
    assert.equal(persisted.length, 1, 'app admission must prevent duplicate writes');

    await onMessage({ ...firstEvent, id: syntheticDiscordId(8), guildId: 'other-guild' });
    assert.equal(claims.size, 1, 'an out-of-scope guild must not claim or read state');

    const urlContext = await import('../../services/url-context');
    const fetchContext = spyOn(urlContext, 'fetchUrlContextBlock').mockResolvedValue({
      items: [],
      block: ''
    });
    sdkIngress.handle({
      ...packet,
      id: syntheticDiscordId(9),
      author: alice,
      content: `<@${appId}> Describe how a bell works. https://example.invalid/bell`,
      mentions: [bot]
    });
    await Promise.all(pending);
    assert.equal(fetchContext.mock.calls.length, 1);
    fetchContext.mockRestore();
    assert.equal(modelInputs.length, 2, 'a distinct member and event must be processed');
    assert.match(JSON.stringify(modelInputs[1]), /Describe how a bell works/);
    assert(!JSON.stringify(modelInputs[1]).includes('Explain how a bicycle chain works'));
    assert.equal(responses.length, 2);
    assert.equal(persisted.length, 2);

    if (managedMode) {
      const variants = [
        'SYNTHETIC_CUSTOM_OVERRIDE',
        'SYNTHETIC_MANAGED_ON',
        'SYNTHETIC_MANAGED_OFF'
      ];
      const expected =
        process.argv[2] === 'regression-managed-custom'
          ? variants[0]
          : process.argv[2] === 'regression-managed-on'
            ? variants[1]
            : variants[2];
      const threadId = syntheticDiscordId(10);
      Reflect.get(sdk.channels, '_add').call(
        sdk.channels,
        {
          id: threadId,
          guild_id: guildId,
          parent_id: channelId,
          name: 'fixture-thread',
          type: discord.ChannelType.PublicThread,
          thread_metadata: { archived: false, auto_archive_duration: 60 }
        },
        guild
      );
      sdkIngress.handle({
        ...packet,
        id: syntheticDiscordId(11),
        channel_id: threadId,
        content: `<@${appId}> Explain the literal topic gremlins.`,
        mentions: [bot]
      });
      await Promise.all(pending);
      assert.equal(modelInputs.length, 3);
      for (const input of [modelInputs[0], modelInputs[2]]) {
        const request = JSON.stringify(input);
        assert.deepEqual(
          variants.filter(value => request.includes(value)),
          [expected]
        );
      }
      assert(JSON.stringify(modelInputs[2]).includes('literal topic gremlins'));
      return;
    }
    const [onBulkDelete] = appClient.listeners(discord.Events.MessageBulkDelete);
    assert(onBulkDelete);
    const channel = sdk.channels.cache.get(channelId);
    assert(channel?.isTextBased() && !channel.isDMBased());
    const originalId = syntheticDiscordId(19);
    const survivingId = syntheticDiscordId(20);
    const originalText = 'Draw an image of my imaginary garden with cobalt lilies.';
    const original = Reflect.get(channel.messages, '_add').call(channel.messages, {
      ...packet,
      id: originalId,
      content: originalText
    });
    const surviving = Reflect.get(channel.messages, '_add').call(channel.messages, {
      ...packet,
      id: survivingId,
      content: 'Thanks for sharing.',
      author: bot,
      message_reference: { message_id: originalId, channel_id: channelId, guild_id: guildId }
    });
    previousRows.push(
      ...[original, surviving].map((msg, index) => ({
        guildId,
        channelId,
        userId: msg.author.id,
        requesterUserId: memberId,
        content: msg.content,
        role: index === 0 ? 'user' : 'assistant',
        createdAt: new Date(),
        discordMessageId: msg.id,
        sourceMessageId: originalId,
        turnId: 'handoff',
        turnSequence: index,
        promptEligible: true
      }))
    );
    let sourceExists = true;
    const checked: string[] = [];
    Object.defineProperty(channel, 'permissionsFor', {
      configurable: true,
      value: () => ({ has: () => true })
    });
    Object.defineProperty(channel.messages, 'fetch', {
      configurable: true,
      value: async (param: string | { message: string; force?: boolean }) => {
        const id = typeof param === 'string' ? param : param.message;
        const forced = typeof param !== 'string' && param.force;
        if (forced) checked.push(id);
        if (id === originalId && forced && !sourceExists) throw new Error('Unknown message');
        return id === originalId ? original : surviving;
      }
    });
    const handoff = {
      ...packet,
      content: `<@${appId}> Explain that in more detail please.`,
      author: alice,
      mentions: [bot],
      message_reference: { message_id: survivingId, channel_id: channelId, guild_id: guildId }
    };
    if (editedHandoff) {
      previousRows.unshift(
        ...previousRows.map((row, index) => ({
          ...row,
          discordMessageId: syntheticDiscordId(17 + index),
          turnId: 'earlier'
        }))
      );
      const batch = spyOn(sdk.rest, 'get').mockResolvedValue([
        { ...packet, id: syntheticDiscordId(88), content: unrelatedMessage },
        ...previousRows.map(row => ({ ...packet, id: row.discordMessageId }))
      ]);
      sdkIngress.handle({ ...handoff, id: syntheticDiscordId(30), author: speaker });
      await Promise.all(pending);
      assert.equal(batch.mock.calls.length, 0, 'same requester skips visibility reads');
      // Resolving the direct Discord reply still checks its two messages separately.
      const directReads = checked.splice(0);
      assert.equal(directReads.length, 2);

      sdkIngress.handle({ ...handoff, id: syntheticDiscordId(31) });
      await Promise.all(pending);
      assert.equal(batch.mock.calls.length, 1);
      assert.deepEqual(checked.splice(0), directReads);
      assert(JSON.stringify(modelInputs.at(-1)).includes(originalText));
      assert(!JSON.stringify([modelInputs, persisted]).includes(unrelatedMessage));
      assert(!channel.messages.cache.has(syntheticDiscordId(88)));

      Object.defineProperty(channel, 'permissionsFor', { value: () => ({ has: () => false }) });
      sdkIngress.handle({ ...handoff, id: syntheticDiscordId(32) });
      await Promise.all(pending);
      assert.equal(batch.mock.calls.length, 1, 'denied history must not reach Discord');
      assert.deepEqual(checked.splice(0), directReads);
      assert(!JSON.stringify(modelInputs.at(-1)).includes(originalText));
      Object.defineProperty(channel, 'permissionsFor', { value: () => ({ has: () => true }) });
      batch.mockRestore();
      previousRows.splice(0, 2);
      original._patch({
        id: originalId,
        content: 'Updated garden description.',
        edited_timestamp: new Date().toISOString()
      });
    }
    const exactRoutes = [originalId, survivingId].map(id =>
      discord.Routes.channelMessage(channelId, id)
    );
    const exact = spyOn(sdk.rest, 'get').mockImplementation(async route => {
      if (route === exactRoutes[0]) {
        if (!sourceExists) throw new Error('Unknown message');
        return {
          ...packet,
          id: originalId,
          edited_timestamp: editedHandoff ? '2026-01-01T00:00:00Z' : null
        };
      }
      assert.equal(route, exactRoutes[1]);
      return { ...packet, id: survivingId };
    });
    sdkIngress.handle({ ...handoff, id: syntheticDiscordId(21) });
    await Promise.all(pending);
    assert.deepEqual(
      exact.mock.calls.map(([route]) => route),
      exactRoutes
    );
    assert.deepEqual(checked, [survivingId, originalId]);
    assert.equal(
      JSON.stringify(modelInputs.at(-1)).includes(originalText),
      !editedHandoff,
      'cross-member history must use the current source revision'
    );
    if (editedHandoff) assert(!JSON.stringify(persisted.at(-1)).includes(originalText));

    if (!editedHandoff) {
      for (const [author, id, expected] of [
        [speaker, 43, /\/draw/],
        [alice, 44, /image or a written response/]
      ] as const) {
        sdkIngress.handle({
          ...handoff,
          id: syntheticDiscordId(id),
          author,
          content: `<@${appId}> Generate me another one.`
        });
        await Promise.all(pending);
        assert.match(responses.at(-1)?.content ?? '', expected);
      }
    }

    const deleted = new discord.Collection([
      [originalId, original],
      [syntheticDiscordId(25), { ...original, id: syntheticDiscordId(25), inGuild: () => true }]
    ]);
    await onBulkDelete(deleted, channel);
    assert.deepEqual(deletedTurns.at(-1), [
      guildId,
      channelId,
      [originalId, syntheticDiscordId(25)]
    ]);
    // Keep the persisted and SDK snapshots stale to exercise the read-time privacy boundary independently.
    sourceExists = false;
    checked.length = 0;
    exact.mockClear();
    sdkIngress.handle({ ...handoff, id: syntheticDiscordId(22) });
    await Promise.all(pending);
    assert.deepEqual(
      exact.mock.calls.map(([route]) => route),
      exactRoutes
    );
    exact.mockRestore();
    assert.deepEqual(checked, [survivingId, originalId]);
    assert.equal(modelInputs.length, editedHandoff ? 7 : 4);
    assert(
      !JSON.stringify(modelInputs.at(-1)).includes(originalText),
      'a surviving bot reply must not restore the deleted prompt'
    );
    assert(
      !JSON.stringify(persisted.at(-1)).includes(originalText),
      'the handoff must not persist a stale copy of the deleted source'
    );
    const recoveryStart = analyticsEvents.length;
    const accuracyStart = quotaAccuracy.length;
    const anomalousUsage = {
      reason: 'invalid_counters',
      reportedUsage: { promptTokens: 10, completionTokens: 5, totalTokens: 16 }
    } as const;
    nextTextResponses.push(
      {
        content: 'Fixture rejected candidate.',
        provider: 'openai',
        model: 'fixture-openai-reported',
        requestedModel: 'fixture-openai-requested',
        usageAnomaly: anomalousUsage
      },
      {
        content: 'A gear transmits rotational force.',
        provider: 'xai',
        model: 'fixture-xai-reported',
        requestedModel: 'fixture-xai-requested',
        usage: { promptTokens: 13, completionTokens: 7, totalTokens: 20 }
      }
    );
    sdkIngress.handle({
      ...packet,
      id: syntheticDiscordId(26),
      content: `<@${appId}> Explain how a gear works.`,
      mentions: [bot]
    });
    await Promise.all(pending);
    assert.equal(responses.at(-1)?.content, 'A gear transmits rotational force.');
    const [primaryUsage, recoveredUsage] = analyticsEvents.slice(recoveryStart);
    assert.equal(analyticsEvents.length - recoveryStart, 2);
    assert.equal(primaryUsage?.eventType, 'provider_usage');
    assert.equal(primaryUsage?.provider, 'openai');
    assert.equal(primaryUsage?.model, 'fixture-openai-reported');
    assert.equal(primaryUsage?.metadata?.requestedModel, 'fixture-openai-requested');
    assert.deepEqual(primaryUsage?.metadata?.usageAnomaly, anomalousUsage);
    assert.equal(primaryUsage?.tokensUsed, undefined);
    assert.equal(recoveredUsage?.eventType, 'message_response');
    assert.equal(recoveredUsage?.provider, 'xai');
    assert.equal(recoveredUsage?.model, 'fixture-xai-reported');
    assert.equal(recoveredUsage?.metadata?.requestedModel, 'fixture-xai-requested');
    assert.equal(recoveredUsage?.metadata?.usageAnomaly, undefined);
    assert.equal(recoveredUsage?.tokensUsed, 20);
    assert.deepEqual(
      quotaAccuracy.slice(accuracyStart).map(args => args.at(-1)),
      [7]
    );

    const beforeFailure = analyticsEvents.length;
    nextTextResponses.push(
      {
        content: 'Fixture rejected candidate.',
        provider: 'openai',
        model: 'measured-primary',
        usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 }
      },
      new Error('Fixture recovery unavailable')
    );
    sdkIngress.handle({
      ...packet,
      id: syntheticDiscordId(28),
      content: `<@${appId}> Explain a clock gear.`,
      mentions: [bot]
    });
    await Promise.all(pending);
    const measured = analyticsEvents
      .slice(beforeFailure)
      .filter(event => event.model === 'measured-primary');
    assert.equal(measured.length, 1);
    assert.equal(measured[0]?.eventType, 'provider_usage');
    assert.equal(measured[0]?.tokensUsed, 14);
    assert.deepEqual(
      quotaAccuracy.slice(accuracyStart).map(args => args.at(-1)),
      [7, 4]
    );
    nextTextResponses.push({ content: 'Done! Here’s your image of a fox.', model: 'fixture-text' });
    sdkIngress.handle({
      ...packet,
      id: syntheticDiscordId(39),
      content: `<@${appId}> Tell me about a fox.`,
      mentions: [bot]
    });
    await Promise.all(pending);
    assert.equal(
      responses.at(-1)?.content,
      'No image is attached. You can request one with /draw.'
    );
    assert(!JSON.stringify(persisted).includes('Here’s your image of a fox.'));
    const beforeImage = modelInputs.length;
    nextTextResponses.push({
      content: 'https://example.invalid/fabricated.png',
      model: 'fixture-text'
    });
    sdkIngress.handle({
      ...packet,
      id: syntheticDiscordId(40),
      content: `<@${appId}> Generate me an image of a fox.`,
      mentions: [bot]
    });
    await Promise.all(pending);
    assert.match(responses.at(-1)?.content ?? '', /\/draw/);
    sdkIngress.handle({
      ...packet,
      id: syntheticDiscordId(41),
      content: `<@${appId}> Generate me one.`,
      mentions: [bot]
    });
    await Promise.all(pending);
    assert.match(responses.at(-1)?.content ?? '', /image or a written response/);
    assert.equal(modelInputs.length, beforeImage);
    sdkIngress.handle({
      ...packet,
      id: syntheticDiscordId(42),
      content: `<@${appId}> What is the example URL?`,
      mentions: [bot]
    });
    await Promise.all(pending);
    assert.equal(responses.at(-1)?.content, 'https://example.invalid/fabricated.png');
    const requestsBeforeOutage = modelInputs.length;
    const repliesBeforeOutage = responses.length;
    disableModeration();
    sdkIngress.handle({ ...packet, id: syntheticDiscordId(10) });
    await Promise.all(pending);
    assert.equal(modelInputs.length, requestsBeforeOutage, 'safety outage must prevent generation');
    assert.equal(
      responses.length,
      repliesBeforeOutage + 1,
      'safety outage must return one controlled reply'
    );
    const outageResponse = responses.at(-1);
    assert(outageResponse);
    assert.notEqual(outageResponse.content, 'The chain transfers power.');
    assert.deepEqual(outageResponse.allowedMentions, { repliedUser: false, parse: [] });
    // The normal fixture admits its per-user burst. The development exemption admits every recall.
    const recallClaims = claims.size;
    for (let i = 0; i < 12; i++) {
      sdkIngress.handle({
        ...packet,
        id: syntheticDiscordId(300 + i),
        author: { ...alice, id: syntheticDiscordId(500) },
        content: `<@${appId}> recall: test`
      });
      await Promise.all(pending);
    }
    assert.equal(claims.size - recallClaims, searchEnabled ? 12 : 10);
    const { CommunityMemoryStore } = await import('../../database/community-memory');
    const eligibility = spyOn(CommunityMemoryStore.prototype, 'captureMode').mockResolvedValue(
      'automatic'
    );
    try {
      for (let i = 0; i < 12; i++) {
        sdkIngress.handle({
          ...packet,
          id: syntheticDiscordId(600 + i),
          author: { ...alice, id: syntheticDiscordId(650) },
          content: 'Meeting notes',
          mentions: []
        });
        await Promise.all(pending);
        await yieldToEvents();
      }
      assert.equal(
        eligibility.mock.calls.length,
        10,
        'exhausted author must not occupy a capture slot for eligibility lookup'
      );
    } finally {
      eligibility.mockRestore();
    }
  } finally {
    await sdk.destroy();
  }
}
