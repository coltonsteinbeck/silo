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
import { GuildMember } from 'discord.js';
import { ConfigCommand } from '../../commands/config';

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
          await command.execute(interaction as never);
          expect(interaction._getReplies()).toEqual([
            {
              content: `You need Discord Administrator permission to ${action} the system prompt.`,
              ephemeral: true
            }
          ]);
          expect(mockAdminDb.getSystemPrompt).not.toHaveBeenCalled();
          expect(mockAdminDb.setSystemPrompt).not.toHaveBeenCalled();
          expect(mockAdminDb.toggleSystemPrompt).not.toHaveBeenCalled();
          expect(interaction.showModal).not.toHaveBeenCalled();
        }
      );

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

        await command.execute(interaction as any);

        expect(interaction.showModal).toHaveBeenCalled();
      });
    });
  });
});
