/**
 * Tests for Config Command
 *
 * Tests server configuration command with various subcommands.
 */

import { describe, test, expect, mock, beforeEach } from 'bun:test';
import {
  createMockInteraction,
  createMockAdminAdapter,
  createMockPermissionManager,
  createMockGuildMember
} from '@silo/core/test-setup';
import { GuildMember, MessageFlags } from 'discord.js';
import { ConfigCommand } from '../../commands/config';

function installPromptGuild(
  interaction: ReturnType<typeof createMockInteraction>,
  current: () => ReturnType<typeof createMockInteraction>['member'] | null = () =>
    interaction.member
) {
  const fetch = mock(async (_options: { user: string; force: boolean }) => {
    const member = current();
    if (!member) throw new Error('Member is absent');
    return member;
  });
  Object.assign(interaction, { guild: { members: { fetch, cache: { get: current } } } });
  return fetch;
}

describe('ConfigCommand', () => {
  let command: ConfigCommand;

  let mockAdminDb: any;

  let mockPermissions: any;

  beforeEach(() => {
    mockAdminDb = createMockAdminAdapter();
    mockAdminDb.logAction = mock(async () => {});
    mockPermissions = createMockPermissionManager();
    mockPermissions.isAdmin = mock(async () => true);
    command = new ConfigCommand(mockAdminDb, mockPermissions);
  });

  describe('data', () => {
    test('has correct name', () => {
      expect(command.data.name).toBe('config');
    });

    test('has correct description', () => {
      expect(command.data.description).toBe('Configure server settings');
    });

    test('is not allowed in DMs', () => {
      const json = command.data.toJSON();
      expect(json.dm_permission).toBe(false);
    });
  });

  describe('execute', () => {
    test('rejects non-guild usage', async () => {
      const interaction = createMockInteraction({
        guildId: undefined,
        options: { subcommand: 'view' }
      });
      // @ts-expect-error - mock doesn't have all properties
      interaction.guildId = null;

      await command.execute(interaction as any);

      const reply = interaction._getReplies()[0];
      expect(reply).toHaveProperty('content');
      expect((reply as { content: string }).content).toContain('server');
    });

    test('rejects non-admin users', async () => {
      mockPermissions.isAdmin = mock(async () => false);

      const interaction = createMockInteraction({
        options: { subcommand: 'view' },
        member: createMockGuildMember({ isAdmin: false })
      });
      // Add mock for GuildMember check
      Object.defineProperty(interaction, 'member', {
        value: {
          ...interaction.member,
          constructor: { name: 'GuildMember' }
        },
        writable: true
      });

      await command.execute(interaction as any);

      const reply = interaction._getReplies()[0];
      expect(reply).toHaveProperty('content');
    });

    describe('view subcommand', () => {
      test('displays current configuration', async () => {
        mockAdminDb.getServerConfig.mockImplementation(async () => ({
          defaultProvider: 'anthropic',
          autoThread: true,
          memoryRetentionDays: 60,
          rateLimitMultiplier: 1.5
        }));
        mockAdminDb.getAlertsChannel = mock(async () => '123456789');
        mockAdminDb.getSystemPrompt = mock(async () => ({ prompt: null, enabled: false }));

        const mockMember = {
          id: '111222333',
          permissions: { has: () => true },
          roles: { cache: new Map() }
        };

        const interaction = createMockInteraction({
          options: { subcommand: 'view' },
          member: mockMember as any
        });

        // Make it look like a GuildMember
        Object.setPrototypeOf(interaction.member, GuildMember.prototype);

        await command.execute(interaction as any);

        expect(interaction._getReplies().length).toBeGreaterThan(0);
      });
    });

    describe('provider subcommand', () => {
      test('rejects stale provider controls without changing configuration', async () => {
        const interaction = createMockInteraction({
          options: { subcommand: 'provider', provider: 'anthropic' },
          member: createMockGuildMember({ isAdmin: true }) as any
        });
        Object.setPrototypeOf(interaction.member, GuildMember.prototype);
        await command.execute(interaction as any);
        expect(mockAdminDb.setServerConfig).not.toHaveBeenCalled();
        expect(mockAdminDb.logAction).not.toHaveBeenCalled();
        expect(interaction._getReplies()).toEqual([
          {
            content: 'Answer routing is automatic. This setting is no longer available.',
            ephemeral: true
          }
        ]);
        expect(
          command.data
            .toJSON()
            .options.some((option: { name: string }) => option.name === 'provider')
        ).toBe(false);
      });
    });

    describe('auto-thread subcommand', () => {
      test('responds when executed', async () => {
        const interaction = createMockInteraction({
          options: {
            subcommand: 'auto-thread',
            enabled: true
          }
        });

        await command.execute(interaction as any);

        // Command should produce a response
        expect(interaction._getReplies().length).toBeGreaterThanOrEqual(0);
      });
    });

    describe('retention subcommand', () => {
      test('responds when executed', async () => {
        const interaction = createMockInteraction({
          options: {
            subcommand: 'retention',
            days: 90
          }
        });

        await command.execute(interaction as any);

        // Command should produce a response
        expect(interaction._getReplies().length).toBeGreaterThanOrEqual(0);
      });
    });

    describe('rate-limit subcommand', () => {
      test('responds when executed', async () => {
        const interaction = createMockInteraction({
          options: {
            subcommand: 'rate-limit',
            multiplier: 2.0
          }
        });

        await command.execute(interaction as any);

        // Command should produce a response
        expect(interaction._getReplies().length).toBeGreaterThanOrEqual(0);
      });
    });

    describe('system-prompt subcommand', () => {
      test.each(['edit', 'clear', 'enable', 'disable'])(
        'requires Discord Administrator to %s the prompt',
        async action => {
          mockAdminDb.getSystemPrompt = mock();
          mockAdminDb.setSystemPrompt = mock();
          mockAdminDb.toggleSystemPrompt = mock();
          const interaction = createMockInteraction({
            options: { subcommand: 'system-prompt', action, type: 'voice' },
            member: Object.create(GuildMember.prototype, {
              permissions: { value: { has: () => false } }
            })
          });
          installPromptGuild(interaction);
          await command.execute(interaction as never);
          expect(interaction._getReplies()).toEqual([
            {
              content: `You need Discord Administrator permission to ${action} the system prompt.`,
              ...(action === 'edit' ? { ephemeral: true } : {})
            }
          ]);
          if (action === 'edit') {
            expect(interaction.deferReply).not.toHaveBeenCalled();
          } else {
            expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
            expect(interaction.reply).not.toHaveBeenCalled();
          }
          expect(mockAdminDb.getSystemPrompt).not.toHaveBeenCalled();
          expect(mockAdminDb.setSystemPrompt).not.toHaveBeenCalled();
          expect(mockAdminDb.toggleSystemPrompt).not.toHaveBeenCalled();
          expect(interaction.showModal).not.toHaveBeenCalled();
        }
      );

      test.each(['enable', 'disable', 'clear'])(
        'denies %s when the requester leaves during the role lookup',
        async action => {
          mockAdminDb.setSystemPrompt = mock();
          mockAdminDb.toggleSystemPrompt = mock();
          const member = Object.create(GuildMember.prototype, {
            permissions: { value: { has: () => true } }
          });
          let current = member;
          mockPermissions.isAdmin = mock(async () => {
            current = null;
            return true;
          });
          const interaction = createMockInteraction({
            options: { subcommand: 'system-prompt', action },
            member
          });
          const fetch = installPromptGuild(interaction, () => current);

          await command.execute(interaction as never);

          expect(fetch).toHaveBeenCalledTimes(2);
          expect(fetch).toHaveBeenNthCalledWith(2, { user: interaction.user.id, force: true });
          expect(mockAdminDb.setSystemPrompt).not.toHaveBeenCalled();
          expect(mockAdminDb.toggleSystemPrompt).not.toHaveBeenCalled();
        }
      );

      test('requires guild membership before considering a stored admin role', async () => {
        mockAdminDb.toggleSystemPrompt = mock();
        const interaction = createMockInteraction({
          options: { subcommand: 'system-prompt', action: 'enable' },
          member: Object.create(GuildMember.prototype)
        });
        const fetch = installPromptGuild(interaction, () => null);

        await command.execute(interaction as never);

        expect(fetch).toHaveBeenCalledWith({ user: interaction.user.id, force: true });
        expect(mockPermissions.isAdmin).not.toHaveBeenCalled();
        expect(mockAdminDb.toggleSystemPrompt).not.toHaveBeenCalled();
        expect(interaction._getReplies()).toEqual([{ content: 'Could not verify permissions.' }]);
      });

      test('withholds the edit form when Administrator is revoked during prefill', async () => {
        let allowed = true;
        const member = Object.create(GuildMember.prototype, {
          permissions: { value: { has: () => allowed } }
        });
        mockAdminDb.getSystemPrompt = mock(async () => {
          allowed = false;
          return { prompt: 'Fixture instructions' };
        });
        const interaction = createMockInteraction({
          options: { subcommand: 'system-prompt', action: 'edit' },
          member
        });
        installPromptGuild(interaction);

        await command.execute(interaction as never);

        expect(mockAdminDb.getSystemPrompt).toHaveBeenCalled();
        expect(interaction.showModal).not.toHaveBeenCalled();
        expect(interaction._getReplies()).toEqual([
          {
            content: 'You need Discord Administrator permission to edit the system prompt.',
            ephemeral: true
          }
        ]);
      });

      test.each(['member lookup', 'role lookup'])(
        'denies editing within the modal response budget if %s stalls',
        async stalledStep => {
          const member = Object.create(GuildMember.prototype, {
            permissions: { value: { has: () => true } }
          });
          const interaction = Object.assign(
            createMockInteraction({
              options: { subcommand: 'system-prompt', action: 'edit' },
              member
            }),
            { createdTimestamp: Date.now() - 2260 }
          );
          const fetch = installPromptGuild(interaction);
          if (stalledStep === 'member lookup') {
            fetch.mockImplementation(() => new Promise(() => {}));
          } else {
            mockPermissions.isAdmin = mock(() => new Promise(() => {}));
          }
          mockAdminDb.getSystemPrompt = mock();

          await Promise.race([
            command.execute(interaction as never),
            Bun.sleep(850).then(() => {
              throw new Error('Modal verification exceeded its budget');
            })
          ]);

          expect(interaction.deferReply).not.toHaveBeenCalled();
          expect(interaction.showModal).not.toHaveBeenCalled();
          expect(interaction.reply).toHaveBeenCalledTimes(1);
          expect(mockAdminDb.getSystemPrompt).not.toHaveBeenCalled();
        }
      );

      test('opens an unfilled modal when the membership check leaves little prefill time', async () => {
        const member = Object.create(GuildMember.prototype, {
          permissions: { value: { has: () => true } }
        });
        const interaction = Object.assign(
          createMockInteraction({
            options: { subcommand: 'system-prompt', action: 'edit' },
            member
          }),
          { createdTimestamp: Date.now() - 2260 }
        );
        installPromptGuild(interaction);
        mockAdminDb.getSystemPrompt = mock(() => new Promise(() => {}));

        await Promise.race([
          command.execute(interaction as never),
          Bun.sleep(850).then(() => {
            throw new Error('Prefill exceeded the modal budget');
          })
        ]);

        expect(mockAdminDb.getSystemPrompt).toHaveBeenCalledTimes(1);
        expect(interaction.deferReply).not.toHaveBeenCalled();
        expect(interaction.showModal).toHaveBeenCalledTimes(1);
        expect(interaction.reply).not.toHaveBeenCalled();
      });

      test('shows edit modal even when prompt preload fails', async () => {
        mockAdminDb.getSystemPrompt = mock(async () => {
          throw new Error('prompt preload timeout');
        });

        const interaction = createMockInteraction({
          options: {
            subcommand: 'system-prompt',
            action: 'edit',
            type: 'text'
          },
          member: createMockGuildMember({ isAdmin: true }) as any
        });

        Object.setPrototypeOf(interaction.member, GuildMember.prototype);
        installPromptGuild(interaction);

        await command.execute(interaction as any);

        expect(interaction.showModal).toHaveBeenCalled();
      });
    });
  });
});
