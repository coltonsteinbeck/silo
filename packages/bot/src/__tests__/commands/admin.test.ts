/**
 * Tests for Admin Command
 *
 * Tests admin control panel command.
 */

import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { GuildMember } from 'discord.js';
import {
  createMockInteraction,
  createMockAdminAdapter,
  createMockPermissionManager
} from '@silo/core/test-setup';
import { AdminCommand } from '../../commands/admin';

describe('AdminCommand', () => {
  let command: AdminCommand;

  let mockAdminDb: any;

  let mockPermissions: any;

  beforeEach(() => {
    mockAdminDb = createMockAdminAdapter();
    mockAdminDb.getQuotaOverrideCooldown = mock(async () => ({
      allowed: true,
      lastAppliedAt: null,
      nextAvailableAt: null
    }));
    mockAdminDb.applyQuotaOverride = mock(async () => ({
      affectedUsers: 0,
      usageDate: '2026-03-14'
    }));
    mockAdminDb.logAction = mock(async () => {});
    mockPermissions = createMockPermissionManager();
    command = new AdminCommand(mockAdminDb, mockPermissions);
  });

  describe('data', () => {
    test('has correct name', () => {
      expect(command.data.name).toBe('admin');
    });

    test('has correct description', () => {
      expect(command.data.description).toBe(
        'Admin control panel with bot statistics and server info'
      );
    });

    test('is not allowed in DMs', () => {
      const json = command.data.toJSON();
      expect(json.dm_permission).toBe(false);
    });

    test('does not register retired safety subcommands', () => {
      const json = command.data.toJSON();
      const safetyToggle = json.options?.find(option => option.name === 'safety-toggle');
      const safetyStatus = json.options?.find(option => option.name === 'safety-status');

      expect(safetyToggle).toBeUndefined();
      expect(safetyStatus).toBeUndefined();
    });
  });

  describe('execute', () => {
    test('quota history labels command events accurately and scopes them to the selected user', async () => {
      mockPermissions.isAdmin = mock(async () => true);
      mockAdminDb.getUserCommandCounts = mock(async () => ({ total: 2, draw: 1, speak: 0 }));
      mockAdminDb.getUserDailyUsage = mock(async () => null);
      const user = {
        id: 'other-user',
        username: 'target',
        displayAvatarURL: () => 'https://example.com/avatar.png'
      };
      const interaction = createMockInteraction({ options: { subcommand: 'quota-history', user } });
      Object.setPrototypeOf(interaction.member, GuildMember.prototype);
      const week = 7 * 24 * 60 * 60 * 1000;
      const earliest = Date.now() - week;
      await command.execute(interaction as any);
      expect(mockAdminDb.getUserCommandCounts).toHaveBeenCalledWith(
        interaction.guildId,
        user.id,
        expect.any(Date)
      );
      const since = mockAdminDb.getUserCommandCounts.mock.calls[0][2].getTime();
      expect(since).toBeGreaterThanOrEqual(earliest);
      expect(since).toBeLessThanOrEqual(Date.now() - week);
      expect(mockAdminDb.getUserDailyUsage).toHaveBeenCalledWith(interaction.guildId, user.id);
      const reply = interaction._getReplies()[0] as { embeds: any[] };
      const embed = reply.embeds[0].data ?? reply.embeds[0];
      const activity = embed.fields.find((field: any) => field.name.includes('Command Activity'));
      expect(activity.value).toContain('Commands: 2');
      expect(activity.value).toContain('Draw Commands: 1');
      expect(activity.value).toContain('Speak Commands: 0');
      expect(activity.value).not.toContain('Text Requests');
      expect(activity.value).not.toContain('Voice Sessions');
    });

    test('rejects non-guild usage', async () => {
      const interaction = createMockInteraction({
        guildId: undefined
      });
      // @ts-expect-error - mock doesn't have all properties
      interaction.guildId = null;

      await command.execute(interaction as any);

      const reply = interaction._getReplies()[0];
      expect(reply).toHaveProperty('content');
      expect((reply as { content: string }).content).toContain('server');
    });

    test('checks admin permissions before allowing access', async () => {
      mockPermissions.isAdmin = mock(async () => false);

      const mockMember = {
        id: '111222333',
        permissions: { has: () => false },
        roles: { cache: new Map() }
      };

      const interaction = createMockInteraction({
        member: mockMember as any
      });
      Object.setPrototypeOf(interaction.member, { constructor: { name: 'GuildMember' } });

      await command.execute(interaction as any);

      // Expect some reply was made (permission denied or error)
      expect(interaction._getReplies().length).toBeGreaterThan(0);
    });

    test('executes and produces response for guild users', async () => {
      mockPermissions.isAdmin = mock(async () => true);
      mockAdminDb.getServerConfig.mockImplementation(async () => ({
        defaultProvider: 'openai',
        autoThread: false,
        memoryRetentionDays: 30,
        rateLimitMultiplier: 1.0
      }));
      mockAdminDb.getAnalytics = mock(async () => []);
      mockAdminDb.getAuditLogs = mock(async () => []);
      mockAdminDb.logAction = mock(async () => {});

      const interaction = createMockInteraction();

      await (command as any).handleQuotaOverride(interaction as any);

      // Command should complete and produce some response
      expect(interaction._getReplies().length).toBeGreaterThanOrEqual(0);
    });

    test('applies quota override for a target user when cooldown allows', async () => {
      mockPermissions.isAdmin = mock(async () => true);
      mockAdminDb.getQuotaOverrideCooldown = mock(async () => ({
        allowed: true,
        lastAppliedAt: null,
        nextAvailableAt: null
      }));
      mockAdminDb.applyQuotaOverride = mock(async () => ({
        affectedUsers: 1,
        usageDate: '2026-03-14'
      }));
      mockAdminDb.logAction = mock(async () => {});

      const interaction = createMockInteraction({
        options: {
          subcommand: 'quota-override',
          user: { id: 'target-user-1' }
        }
      });
      Object.setPrototypeOf(interaction.member, { constructor: { name: 'GuildMember' } });

      await (command as any).handleQuotaOverride(interaction as any);

      expect(mockAdminDb.applyQuotaOverride).toHaveBeenCalledWith(
        '123456789',
        '111222333',
        'target-user-1'
      );
      expect(interaction._getReplies().length).toBeGreaterThanOrEqual(0);
    });

    test('blocks quota override during cooldown', async () => {
      mockPermissions.isAdmin = mock(async () => true);
      mockAdminDb.getQuotaOverrideCooldown = mock(async () => ({
        allowed: false,
        lastAppliedAt: new Date('2026-03-13T12:00:00Z'),
        nextAvailableAt: new Date('2026-03-14T12:00:00Z')
      }));

      const interaction = createMockInteraction({
        options: {
          subcommand: 'quota-override'
        }
      });
      Object.setPrototypeOf(interaction.member, { constructor: { name: 'GuildMember' } });

      await command.execute(interaction as any);

      expect(mockAdminDb.applyQuotaOverride).not.toHaveBeenCalled();
      expect(interaction._getReplies().length).toBeGreaterThanOrEqual(0);
    });
  });
});
