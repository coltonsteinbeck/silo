import { describe, expect, mock, test } from 'bun:test';
import { Client, GatewayIntentBits, Partials } from 'discord.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Exercise the installed discord.js action with the runtime's configured partials.
const source = readFileSync(resolve(import.meta.dir, '../../app.ts'), 'utf8');
const partials = source.match(/partials:\s*\[([^\]]+)\]/)?.[1] ?? '';
const configured = [Partials.Message, Partials.Reaction].filter(partial =>
  partials.includes(partial === Partials.Message ? 'Partials.Message' : 'Partials.Reaction')
);

describe('Discord reaction client action', () => {
  test.each([false, true])('emits for a Silo message with partial=%s', partial => {
    const client = new Client({
      intents: [GatewayIntentBits.GuildMessageReactions],
      partials: configured
    });
    Object.defineProperty(client, 'user', { value: { id: 'bot-1' } });
    const action = (client as unknown as { actions: { MessageReactionAdd: any } }).actions
      .MessageReactionAdd;
    const reaction = { _add: mock(() => {}) };
    const message = { partial, reactions: { _add: mock(() => reaction) } };
    action.getUserFromMember = () => ({ id: 'user-1' });
    action.getChannel = () => ({ isTextBased: () => true });
    action.getMessage = () => message;
    const received = mock(() => {});
    client.on('messageReactionAdd', received);
    action.handle({
      emoji: { name: '👍' },
      user_id: 'user-1',
      channel_id: 'channel-1',
      message_id: 'message-1'
    });
    expect(received).toHaveBeenCalledTimes(1);
  });
});
