import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { GuildMember } from 'discord.js';
import {
  createMockAdminAdapter,
  createMockInteraction,
  createMockPermissionManager
} from '@silo/core/test-setup';
import { AdminCommand } from '../../commands/admin';
import { AnalyticsCommand } from '../../commands/analytics';
import { ModCommand } from '../../commands/mod';

const root = resolve(import.meta.dir, '../../../../..');

/** Permission or database work that starts before the first Discord acknowledgement. */
export function slowWorkBeforeAck(source: string, slowWork: RegExp): boolean {
  const deferAt = source.search(/deferReply\s*\(/);
  const slowAt = source.search(slowWork);
  return slowAt !== -1 && (deferAt === -1 || slowAt < deferAt);
}

function commandSource(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), 'utf8');
}

test('admin, analytics, and mod acknowledge Discord before role or database work', () => {
  const checks: Array<[string, RegExp]> = [
    ['packages/bot/src/commands/admin.ts', /await this\.permissions\.isAdmin\s*\(/],
    ['packages/bot/src/commands/analytics.ts', /await this\.permissions\.canModerate\s*\(/],
    ['packages/bot/src/commands/mod.ts', /await this\.permissions\.canModerate\s*\(/],
    ['packages/bot/src/commands/feedback.ts', /await this\.adminDb\.submitFeedback\s*\(/]
  ];
  const hits = checks.flatMap(([file, pattern]) =>
    slowWorkBeforeAck(commandSource(file), pattern) ? [file] : []
  );
  if (hits.length > 0) {
    throw new Error(
      'Discord slash work started before the first acknowledgement. Call deferReply before permission lookups or database writes so a slow query cannot outlast the reply window.\n' +
        hits.join('\n')
    );
  }
  expect(hits).toEqual([]);
});

test('flags the acknowledgement order fixed on feedback in f53f28a and still present on /config view', () => {
  const feedbackBeforeFix = `
    try {
      await this.adminDb.submitFeedback({ guildId });
      await interaction.reply({ content: 'saved' });
    } catch {}
  `;
  const configViewOnMain = `
    const isAdmin = await this.permissions.isAdmin(guildId, requesterId, member);
    if (!isAdmin) {
      await respond('You need admin permissions to use this command.');
      return;
    }
  `;
  const adminBeforeFix = `
    const isAdmin = await this.permissions.isAdmin(
      interaction.guildId,
      interaction.user.id,
      member
    );
    if (!isAdmin) {
      await interaction.reply({ content: 'You need admin permissions to use this command.' });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  `;
  expect(slowWorkBeforeAck(feedbackBeforeFix, /await this\.adminDb\.submitFeedback\s*\(/)).toBe(
    true
  );
  expect(slowWorkBeforeAck(configViewOnMain, /await this\.permissions\.isAdmin\s*\(/)).toBe(true);
  expect(slowWorkBeforeAck(adminBeforeFix, /await this\.permissions\.isAdmin\s*\(/)).toBe(true);
  expect(
    slowWorkBeforeAck(
      'await interaction.deferReply({ ephemeral: true });\nawait this.permissions.isAdmin(guildId, userId, member);',
      /await this\.permissions\.isAdmin\s*\(/
    )
  ).toBe(false);
});

async function waitsForAck(
  start: (interaction: any) => Promise<void>,
  hold: { release?: () => void }
) {
  const interaction = createMockInteraction();
  Object.setPrototypeOf(interaction.member, GuildMember.prototype);
  let sawAck = false;
  interaction.deferReply.mockImplementation(async () => {
    sawAck = true;
  });
  const pending = start(interaction);
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(sawAck).toBe(true);
  } finally {
    hold.release?.();
    await pending;
  }
}

test('a slow admin role lookup still sees the interaction acknowledged first', async () => {
  const hold: { release?: () => void } = {};
  const permissions: any = createMockPermissionManager();
  permissions.isAdmin = () =>
    new Promise(resolve => {
      hold.release = () => resolve(false);
    });
  const command = new AdminCommand(createMockAdminAdapter() as any, permissions);
  await waitsForAck(interaction => command.execute(interaction), hold);
});

test('a slow analytics role lookup still sees the interaction acknowledged first', async () => {
  const hold: { release?: () => void } = {};
  const permissions: any = createMockPermissionManager();
  permissions.canModerate = () =>
    new Promise(resolve => {
      hold.release = () => resolve(false);
    });
  const command = new AnalyticsCommand(createMockAdminAdapter() as any, permissions);
  await waitsForAck(interaction => command.execute(interaction), hold);
});

test('a slow mod role lookup still sees the interaction acknowledged first', async () => {
  const hold: { release?: () => void } = {};
  const permissions: any = createMockPermissionManager();
  permissions.canModerate = () =>
    new Promise(resolve => {
      hold.release = () => resolve(false);
    });
  const command = new ModCommand(createMockAdminAdapter() as any, permissions);
  await waitsForAck(interaction => {
    Object.assign(interaction, { guild: { members: { me: {}, cache: new Map() } } });
    return command.execute(interaction);
  }, hold);
});
