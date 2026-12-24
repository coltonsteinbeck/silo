import { expect, test } from 'bun:test';
import { Client, Events, type Guild } from 'discord.js';
import { promptFallbackState } from '../../runtime/prompt-fallback';

test('only a permanent leave resets prompt notices and startup audit for that guild', async () => {
  const client = new Client({ intents: [] });
  const state = promptFallbackState(client);
  const guild = { id: 'a' } as Guild;
  const check = (id: string) => [
    state.shouldNotify(id, 'validation_rejected', 0),
    state.shouldAudit(id)
  ];
  try {
    expect(check('a')).toEqual([true, true]);
    expect(check('b')).toEqual([true, true]);
    client.emit(Events.GuildUnavailable, guild);
    expect(check('a')).toEqual([false, false]);
    client.emit(Events.GuildDelete, guild);
    expect(check('a')).toEqual([true, true]);
    expect(check('b')).toEqual([false, false]);
    expect(state.shouldNotify('b', 'guardrails_rejected', 1)).toBe(true);
    expect(state.shouldNotify('b', 'guardrails_rejected', 30 * 60 * 1000)).toBe(false);
    expect(state.shouldNotify('b', 'guardrails_rejected', 30 * 60 * 1000 + 1)).toBe(true);
  } finally {
    await client.destroy();
  }
});
