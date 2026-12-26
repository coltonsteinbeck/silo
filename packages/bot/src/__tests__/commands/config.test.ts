/**
 * Tests for Config Command
 *
 * Tests server configuration command with various subcommands.
 */

import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';
import { logger } from '@silo/core';
import {
  createMockInteraction,
  createMockPool,
  createMockAdminAdapter,
  createMockPermissionManager,
  createMockGuildMember
} from '@silo/core/test-setup';
import { GuildMember, MessageFlags } from 'discord.js';
import { initializeManagedGuildPolicyRegistry } from '../../security/guild-persona-policy';
import { managedPolicyFixture } from '../fixtures/guild-policy';
import { AdminAdapter } from '../../database/admin-adapter';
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

    test('logs a failed admin lookup without exposing the error or saving settings', async () => {
      const interaction = createMockInteraction({
        options: { subcommand: 'auto-thread', enabled: true },
        member: Object.create(GuildMember.prototype)
      });
      mockPermissions.isAdmin.mockRejectedValueOnce(new Error('private database details'));
      const log = spyOn(logger, 'error').mockImplementation(() => {});
      try {
        await command.execute(interaction as never);
        expect(log.mock.calls).toEqual([
          ['Config admin permission lookup failed', { subcommand: 'auto-thread' }]
        ]);
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(interaction._getReplies()).toEqual([{ content: 'Could not verify permissions.' }]);
        expect(mockAdminDb.setServerConfig).not.toHaveBeenCalled();
        expect(mockAdminDb.logAction).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    describe('view subcommand', () => {
      test('acknowledges privately before a delayed permission denial', async () => {
        mockAdminDb.getConfigView = mock();
        const permission = Promise.withResolvers<boolean>();
        mockPermissions.isAdmin.mockImplementation(() => permission.promise);
        const interaction = createMockInteraction({
          options: { subcommand: 'view' },
          member: createMockGuildMember({ isAdmin: false })
        });
        Object.setPrototypeOf(interaction.member, GuildMember.prototype);

        const pending = command.execute(interaction as any);
        await Promise.resolve();
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(interaction.editReply).not.toHaveBeenCalled();
        permission.resolve(false);
        await pending;
        expect(interaction.editReply).toHaveBeenCalledWith({
          content: 'You need admin permissions to use this command.'
        });
        expect(interaction.reply).not.toHaveBeenCalled();
        expect(mockAdminDb.getConfigView).not.toHaveBeenCalled();
      });

      test.each(['unlocked', 'locked', 'missing'])('shows %s settings in two reads', async mode => {
        const pool = createMockPool();
        const guildId = '100000000000000001';
        const rows =
          mode === 'missing'
            ? []
            : [
                {
                  auto_thread: true,
                  memory_retention_days: 60,
                  rate_limit_multiplier: 1.5,
                  system_prompt: 'private text fixture',
                  voice_system_prompt: mode === 'locked' ? 'private voice fixture' : null,
                  system_prompt_enabled: false
                }
              ];
        pool._setQueryResults([
          { rows, rowCount: rows.length },
          { rows: [{ warning_channel_id: '123456789' }], rowCount: 1 }
        ]);
        command = new ConfigCommand(new AdminAdapter(pool as never), mockPermissions);
        const mockMember = {
          id: '111222333',
          permissions: { has: () => true },
          roles: { cache: new Map() }
        };

        const interaction = createMockInteraction({
          guildId,
          options: { subcommand: 'view' },
          member: mockMember as any
        });

        // Make it look like a GuildMember
        Object.setPrototypeOf(interaction.member, GuildMember.prototype);

        if (mode === 'locked') {
          await initializeManagedGuildPolicyRegistry({
            query: async () => ({ rows: [{ guild_id: guildId, policy: managedPolicyFixture }] })
          } as never);
        }
        try {
          await command.execute(interaction as never);
        } finally {
          if (mode === 'locked') {
            await initializeManagedGuildPolicyRegistry({
              query: async () => ({ rows: [] })
            } as never);
          }
        }
        expect(pool.query).toHaveBeenCalledTimes(2);
        expect(pool.query.mock.calls[0]![0]).toMatchObject({
          values: [guildId],
          query_timeout: 5000,
          text: expect.stringContaining('WHERE guild_id = $1')
        });
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(interaction.editReply).toHaveBeenCalledTimes(1);
        expect(interaction.reply).not.toHaveBeenCalled();
        const settings = interaction._getReplies()[0] as {
          content: string;
          components: Array<{ toJSON: () => { components: Array<{ custom_id: string }> } }>;
        };
        expect(JSON.stringify(settings)).not.toContain('private');
        expect(settings.content).toContain('Alerts Channel: <#123456789>');
        expect(settings.content).toContain(mode === 'missing' ? '30 days' : '60 days');
        if (mode === 'locked') {
          expect(settings.content.match(/Managed by server policy/g)).toHaveLength(2);
          expect(settings.components).toEqual([]);
          return;
        }
        expect(settings.content).toContain(
          'Voice System Prompt: No override · text fallback when eligible'
        );
        expect(settings.content).toContain(
          mode === 'missing'
            ? 'Text System Prompt: No override'
            : 'Text System Prompt: Saved · Disabled'
        );
        expect(settings.components[0]!.toJSON().components.map(button => button.custom_id)).toEqual(
          ['text', 'voice'].map(
            kind => `prompt_edit:${kind}:${interaction.guildId}:${interaction.user.id}`
          )
        );
      });
    });

    test.each(['prompt_edit:text:guild:other', 'prompt_edit:text:other:owner'])(
      'rejects foreign settings button %s',
      async customId => {
        const reply = mock(async () => {});
        await command.openPromptEditor(
          { guildId: 'guild', guild: {}, customId, user: { id: 'owner' }, reply } as never,
          false
        );
        expect(reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
        expect(mockPermissions.isAdmin).not.toHaveBeenCalled();
      }
    );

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
            content: 'Answer routing is automatic. This setting is no longer available.'
          }
        ]);
        expect(
          command.data
            .toJSON()
            .options.some((option: { name: string }) => option.name === 'provider')
        ).toBe(false);
      });
    });

    describe.each([
      ['auto-thread', { enabled: true }, { autoThread: true }],
      ['retention', { days: 14 }, { memoryRetentionDays: 14 }],
      ['rate-limit', { multiplier: 2 }, { rateLimitMultiplier: 2 }],
      ['alerts-channel', { channel: { id: 'alerts' } }, null]
    ] as const)('%s', (subcommand, options, stored) => {
      test.each([true, false])(
        'acknowledges before slow permissions and storage (allowed=%j)',
        async allowed => {
          const interaction = createMockInteraction({
            options: { subcommand, ...options },
            member: Object.create(GuildMember.prototype)
          });
          const permission = Promise.withResolvers<boolean>();
          const audit = Promise.withResolvers<void>();
          mockPermissions.isAdmin = mock(() => permission.promise);
          mockAdminDb.logAction = mock(() => audit.promise);
          const done = command.execute(interaction as never);
          await Bun.sleep(0);
          expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
          expect(mockPermissions.isAdmin).toHaveBeenCalledTimes(1);
          expect(mockAdminDb.setServerConfig).not.toHaveBeenCalled();
          expect(mockAdminDb.setAlertsChannel).not.toHaveBeenCalled();
          permission.resolve(allowed);
          await Bun.sleep(0);
          if (allowed) {
            expect(mockAdminDb.logAction).toHaveBeenCalledTimes(1);
            expect(interaction.editReply).not.toHaveBeenCalled();
            if (stored) {
              expect(await mockAdminDb.getServerConfig(interaction.guildId!)).toMatchObject(stored);
            } else {
              expect(mockAdminDb.setAlertsChannel).toHaveBeenCalledWith(
                interaction.guildId,
                'alerts'
              );
            }
          } else {
            expect(mockAdminDb.setServerConfig).not.toHaveBeenCalled();
            expect(mockAdminDb.setAlertsChannel).not.toHaveBeenCalled();
            expect(mockAdminDb.logAction).not.toHaveBeenCalled();
          }
          audit.resolve();
          await done;
          expect(interaction.deferReply).toHaveBeenCalledTimes(1);
          expect(interaction.editReply).toHaveBeenCalledTimes(1);
          expect(interaction.reply).not.toHaveBeenCalled();
          expect(interaction.editReply).toHaveBeenCalledWith({
            content: expect.stringContaining(allowed ? '✅' : 'admin permissions')
          });
        }
      );
    });

    describe('system-prompt subcommand', () => {
      test.each(['edit', 'clear', 'enable', 'disable'])(
        'requires Discord Administrator to %s the prompt',
        async action => {
          mockAdminDb.getSavedSystemPrompt = mock();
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
          expect(mockAdminDb.getSavedSystemPrompt).not.toHaveBeenCalled();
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
        mockAdminDb.getSavedSystemPrompt = mock(async () => {
          allowed = false;
          return { prompt: 'Fixture instructions' };
        });
        const interaction = createMockInteraction({
          options: { subcommand: 'system-prompt', action: 'edit' },
          member
        });
        installPromptGuild(interaction);

        await command.execute(interaction as never);

        expect(mockAdminDb.getSavedSystemPrompt).toHaveBeenCalled();
        expect(interaction.showModal).not.toHaveBeenCalled();
        expect(interaction._getReplies()).toEqual([
          {
            content: 'You need Discord Administrator permission to edit the system prompt.',
            ephemeral: true
          }
        ]);
      });

      test('privately rejects an editor button when the role lookup fails', async () => {
        const interaction = createMockInteraction({ member: Object.create(GuildMember.prototype) });
        installPromptGuild(interaction);
        mockPermissions.isAdmin = mock(async () => {
          throw new Error('role lookup unavailable');
        });

        await command.openPromptEditor(
          Object.assign(interaction, {
            customId: `prompt_edit:text:${interaction.guildId}:${interaction.user.id}`
          }) as never,
          false
        );

        expect(mockPermissions.isAdmin).toHaveBeenCalledTimes(1);
        expect(interaction.showModal).not.toHaveBeenCalled();
        expect(interaction._getReplies()).toEqual([
          { content: 'Could not verify permissions.', ephemeral: true }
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
          mockAdminDb.getSavedSystemPrompt = mock();

          await Promise.race([
            command.execute(interaction as never),
            Bun.sleep(850).then(() => {
              throw new Error('Modal verification exceeded its budget');
            })
          ]);

          expect(interaction.deferReply).not.toHaveBeenCalled();
          expect(interaction.showModal).not.toHaveBeenCalled();
          expect(interaction.reply).toHaveBeenCalledTimes(1);
          expect(mockAdminDb.getSavedSystemPrompt).not.toHaveBeenCalled();
        }
      );

      async function withVoicePolicy(
        read: () => Promise<unknown>,
        run: (guildId: string) => Promise<void>
      ) {
        const guildId = '1'.repeat(18);
        const previousText = process.env.MANAGED_TEXT_PROMPT_GUILD_ID;
        const previousVoice = process.env.MANAGED_VOICE_PROMPT_GUILD_ID;
        const policy = { ...managedPolicyFixture, customPromptsDisabled: false };
        try {
          process.env.MANAGED_TEXT_PROMPT_GUILD_ID = guildId;
          process.env.MANAGED_VOICE_PROMPT_GUILD_ID = guildId;
          await initializeManagedGuildPolicyRegistry({
            query: async (q: unknown) =>
              typeof q === 'string' ? { rows: [{ guild_id: guildId, policy }] } : read()
          } as never);
          await run(guildId);
        } finally {
          if (previousText === undefined) delete process.env.MANAGED_TEXT_PROMPT_GUILD_ID;
          else process.env.MANAGED_TEXT_PROMPT_GUILD_ID = previousText;
          if (previousVoice === undefined) delete process.env.MANAGED_VOICE_PROMPT_GUILD_ID;
          else process.env.MANAGED_VOICE_PROMPT_GUILD_ID = previousVoice;
          await initializeManagedGuildPolicyRegistry({
            query: async () => ({ rows: [] })
          } as never);
        }
      }

      test('denies voice editing when the policy read exceeds the remaining modal budget', async () => {
        const read = mock(() => new Promise(() => {}));
        await withVoicePolicy(read, async guildId => {
          const interaction = Object.assign(
            createMockInteraction({
              guildId,
              options: { subcommand: 'system-prompt', action: 'edit', type: 'voice' },
              member: Object.create(GuildMember.prototype, {
                permissions: { value: { has: () => true } }
              })
            }),
            { createdTimestamp: Date.now() - 2260 }
          );
          installPromptGuild(interaction);
          mockAdminDb.getSavedSystemPrompt = mock();
          await Promise.race([
            command.execute(interaction as never),
            Bun.sleep(700).then(() => {
              throw new Error('Policy lookup exceeded the modal budget');
            })
          ]);
          expect(read).toHaveBeenCalledTimes(1);
          expect(interaction._getReplies()).toEqual([
            { content: 'Could not verify prompt policy. Please try again.', ephemeral: true }
          ]);
          expect(interaction.showModal).not.toHaveBeenCalled();
          expect(mockAdminDb.getSavedSystemPrompt).not.toHaveBeenCalled();
        });
      });

      test.each(['clear', 'enable', 'disable'])(
        'rejects voice %s if Administrator is lost while reading policy',
        async action => {
          mockAdminDb.setSystemPrompt = mock();
          mockAdminDb.toggleSystemPrompt = mock();
          let admin = true;
          const member = Object.create(GuildMember.prototype, {
            permissions: { value: { has: () => admin } }
          });
          const read = mock(async () => {
            await Promise.resolve();
            admin = false;
            return { rows: [{ enabled: false }] };
          });
          await withVoicePolicy(read, async guildId => {
            const interaction = createMockInteraction({
              guildId,
              member,
              options: { subcommand: 'system-prompt', action, type: 'voice' }
            });
            installPromptGuild(interaction);
            await command.execute(interaction as never);
            expect(read).toHaveBeenCalledTimes(1);
            expect(mockAdminDb.setSystemPrompt).not.toHaveBeenCalled();
            expect(mockAdminDb.toggleSystemPrompt).not.toHaveBeenCalled();
            expect(interaction.editReply).toHaveBeenCalledWith({
              content: `You need Discord Administrator permission to ${action} the system prompt.`
            });
          });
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
        mockAdminDb.getSavedSystemPrompt = mock(() => new Promise(() => {}));

        await Promise.race([
          command.execute(interaction as never),
          Bun.sleep(850).then(() => {
            throw new Error('Prefill exceeded the modal budget');
          })
        ]);

        expect(mockAdminDb.getSavedSystemPrompt).toHaveBeenCalledTimes(1);
        expect(interaction.deferReply).not.toHaveBeenCalled();
        expect(interaction.showModal).toHaveBeenCalledTimes(1);
        expect(interaction.reply).not.toHaveBeenCalled();
      });

      test('shows edit modal even when prompt preload fails', async () => {
        mockAdminDb.getSavedSystemPrompt = mock(async () => {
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

        expect(interaction.showModal).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              custom_id: `system_prompt_modal_text:${interaction.guildId}:${interaction.user.id}`
            })
          })
        );
      });
    });
  });
});

test('prompt status separates storage, switch and effective eligibility', async () => {
  const { promptStatus } = await import('../../commands/prompt-controls');
  const { hashPrompt } = await import('../../security/prompt-policy');
  const previous = process.env.SAFETY_ALLOWED_PROMPT_HASHES;
  try {
    process.env.SAFETY_ALLOWED_PROMPT_HASHES = hashPrompt('Approved');
    expect(promptStatus('Approved', false)).toContain('Disabled');
    expect(promptStatus('Approved', true)).toContain('runtime safety');
    expect(promptStatus('Other', true)).toContain('Inactive');
  } finally {
    if (previous === undefined) delete process.env.SAFETY_ALLOWED_PROMPT_HASHES;
    else process.env.SAFETY_ALLOWED_PROMPT_HASHES = previous;
  }
});
