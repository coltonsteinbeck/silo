/**
 * Tests for Speak Command
 *
 * Tests voice channel join functionality.
 */

import { describe, test, expect, beforeEach, mock, spyOn } from 'bun:test';
import { EventEmitter } from 'node:events';
import { ChannelType } from 'discord.js';
import { createMockInteraction, createMockAdminAdapter } from '@silo/core/test-setup';
import { SpeakCommand } from '../../commands/speak';
import { StopSpeakingCommand } from '../../commands/stopspeaking';
import { VoiceSessionManager, voiceSessionManager } from '../../voice';
import type { VoiceQuotaJournal } from '../../voice/quota-journal';
import type { QuotaMiddleware } from '../../middleware/quota';

function createVoiceInteraction() {
  const voice = {
    id: 'fixture-voice',
    name: 'Voice',
    type: ChannelType.GuildVoice,
    guild: {
      id: 'fixture-guild',
      voiceAdapterCreator: {},
      members: { me: { voice: { serverMute: false, serverDeaf: false } } }
    },
    permissionsFor: () => ({ has: () => true })
  };
  const member = {
    id: 'fixture-member',
    permissions: { has: () => true },
    roles: { cache: new Map() },
    voice: {
      channel: voice,
      channelId: voice.id,
      serverMute: false,
      serverDeaf: false,
      selfMute: false,
      selfDeaf: false
    }
  };
  return {
    ...createMockInteraction({ guildId: voice.guild.id, userId: member.id, member }),
    member,
    id: 'fixture-interaction'
  };
}

describe('SpeakCommand', () => {
  let command: SpeakCommand;

  let mockAdminDb: any;

  beforeEach(() => {
    mockAdminDb = createMockAdminAdapter();
    command = new SpeakCommand(mockAdminDb);
  });

  describe('data', () => {
    test('has correct command name "speak"', () => {
      expect(command.data.name).toBe('speak');
    });

    test('has description mentioning voice functionality', () => {
      expect(command.data.description).toContain('voice');
    });

    test('includes voice selection option', () => {
      const json = command.data.toJSON();
      const voiceOption = json.options?.find(opt => opt.name === 'voice');
      expect(voiceOption).toBeDefined();
    });

    test('exports valid slash command JSON', () => {
      const json = command.data.toJSON();
      expect(json.name).toBe('speak');
      expect(json.description).toBeDefined();
      expect(json.options?.find(option => option.name === 'channel')).toMatchObject({
        channel_types: [ChannelType.GuildVoice]
      });
    });
  });

  describe('execute', () => {
    test('rejects Stage channels before quota admission', async () => {
      const interaction = createVoiceInteraction();
      Object.assign(interaction.member.voice.channel, { type: ChannelType.GuildStageVoice });
      await command.execute(interaction as never);
      expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
      expect(interaction._getReplies()).toEqual([
        { content: 'Please select a regular voice channel.' }
      ]);
    });

    test('defers privately before fetching an explicitly selected channel', async () => {
      const interaction = createVoiceInteraction();
      interaction.options.getChannel.mockReturnValue({ id: 'selected-channel' });
      const fetch = mock(async () => {
        expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
        return null;
      });
      Object.assign(interaction, { guild: { channels: { fetch } } });
      await command.execute(interaction as never);
      expect(fetch).toHaveBeenCalledWith('selected-channel');
      expect(interaction._getReplies()).toEqual([
        { content: 'Could not find the specified channel.' }
      ]);
    });

    test('rejects an unavailable journal before reserving quota or joining', async () => {
      const reserveQuota = mock(async () => {});
      const quota = { reserveQuota } as unknown as QuotaMiddleware;
      const journal = {
        assertReady: mock(async () => {
          expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
          throw new Error('journal unavailable');
        })
      } as unknown as VoiceQuotaJournal;
      const join = spyOn(voiceSessionManager, 'joinChannel');
      const interaction = createVoiceInteraction();
      try {
        await new SpeakCommand(mockAdminDb, quota, journal).execute(interaction as never);
        expect(interaction._getReplies()).toEqual([{ content: 'Voice quota is unavailable.' }]);
        expect(reserveQuota).not.toHaveBeenCalled();
        expect(join).not.toHaveBeenCalled();
      } finally {
        join.mockRestore();
      }
    });

    test.each(['serverMute', 'serverDeaf', 'selfMute', 'selfDeaf'] as const)(
      'denies a requester with %s before using quota',
      async restriction => {
        const interaction = createVoiceInteraction();
        interaction.member.voice[restriction] = true;
        const reserveQuota = mock(async () => {});
        await new SpeakCommand(mockAdminDb, { reserveQuota } as unknown as QuotaMiddleware).execute(
          interaction as never
        );
        expect(interaction._getReplies()).toEqual([
          {
            content: restriction.startsWith('server')
              ? 'Ask a moderator to remove your server mute or deafen before using /speak.'
              : 'Unmute and undeafen yourself in Discord before using /speak.'
          }
        ]);
        expect(reserveQuota).not.toHaveBeenCalled();
      }
    );

    test.each([
      'allowed',
      'permission revoked',
      'left channel',
      'left during reservation',
      'self-muted during reservation',
      'other request joined during reservation',
      'left during join',
      'left during connection',
      'bot muted before authorization',
      'success reply failed twice',
      'success reply was retried',
      'left while replying',
      'session ended while replying',
      'connection dropped while replying',
      'provider rejected the connection',
      'speech in another channel',
      'attempt failed'
    ])('/speak rechecks access after quota admission: %s', async access => {
      const interaction = createVoiceInteraction();
      const activity: string[] = [];
      const releaseUnattemptedQuota = mock(async () => {
        if (access === 'other request joined during reservation')
          throw new Error('temporary release failure');
      });
      const quota = {
        reserveQuota: async () => {
          activity.push('reserve');
          if (access === 'other request joined during reservation') {
            await manager.joinChannel({
              id: 'other-channel',
              guild: interaction.member.voice.channel.guild
            } as never);
          }
          if (access === 'left during reservation')
            interaction.member.voice.channelId = 'another-channel';
          if (access === 'self-muted during reservation') interaction.member.voice.selfMute = true;
          return {
            allowed: true,
            reservation: { idempotencyKey: 'voice-key', reservedAmount: 10 }
          };
        },
        releaseUnattemptedQuota,
        markQuotaAttempted: async () => {
          activity.push('attempt');
          if (access === 'attempt failed') throw new Error('Attempt transition unavailable');
          if (access === 'permission revoked') {
            interaction.member.voice.channel.permissionsFor = () => ({ has: () => false });
          }
          if (access === 'left channel') interaction.member.voice.channelId = 'another-channel';
          if (access === 'bot muted before authorization') {
            interaction.member.voice.channel.guild.members.me.voice.serverMute = true;
          }
        }
      } as unknown as QuotaMiddleware;
      const record = mock((_key: string, _minutes: number, _waitForWriter: boolean) => {});
      const cancel = mock();
      const flush = mock(async () => {});
      const attachConnection = mock();
      const sendGreeting = mock();
      const journal = {
        assertReady: () => {
          activity.push('journal');
        },
        begin: () => activity.push('begin'),
        authorize: () => activity.push('authorize'),
        cancel,
        record,
        flush
      } as unknown as VoiceQuotaJournal;
      const manager = new VoiceSessionManager({
        joinVoice: (({ channelId }: { channelId: string }) => {
          activity.push('join');
          if (access === 'left during join') interaction.member.voice.channelId = 'another-channel';
          return Object.assign(new EventEmitter(), {
            joinConfig: { channelId },
            state: { status: 'ready' },
            destroy: mock()
          });
        }) as never,
        waitForState: async connection => connection,
        createRealtimeSession: () =>
          ({
            connect: async () => {
              activity.push('connect');
              if (access === 'provider rejected the connection')
                throw new Error('Rejected provider upgrade');
              if (access === 'left during connection') {
                interaction.member.voice.channelId = 'another-channel';
              }
            },
            disconnect: async () => 0,
            attachConnection,
            sendGreeting
          }) as never
      });
      const spies = [
        spyOn(voiceSessionManager, 'isUserSpeaking').mockImplementation(
          manager.isUserSpeaking.bind(manager)
        ),
        spyOn(voiceSessionManager, 'isReadyForSpeaker').mockImplementation(
          manager.isReadyForSpeaker.bind(manager)
        ),
        spyOn(voiceSessionManager, 'joinChannel').mockImplementation(
          manager.joinChannel.bind(manager)
        ),
        spyOn(voiceSessionManager, 'startSpeaking').mockImplementation(
          manager.startSpeaking.bind(manager)
        ),
        spyOn(voiceSessionManager, 'stopSpeaking').mockImplementation(
          manager.stopSpeaking.bind(manager)
        ),
        spyOn(voiceSessionManager, 'getActiveSpeakerCount').mockImplementation(
          manager.getActiveSpeakerCount.bind(manager)
        ),
        spyOn(voiceSessionManager, 'leaveGuild').mockImplementation(
          manager.leaveGuild.bind(manager)
        )
      ];
      const priorKey = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = 'synthetic-fixture';
      try {
        if (
          access === 'left while replying' ||
          access === 'session ended while replying' ||
          access === 'connection dropped while replying'
        ) {
          interaction.editReply.mockImplementationOnce(async () => {
            if (access === 'left while replying') {
              interaction.member.voice.channelId = 'other-channel';
            } else if (access === 'connection dropped while replying') {
              const connection = manager.getConnection(interaction.guildId);
              expect(connection).toBeDefined();
              Object.assign(connection!.state, { status: 'disconnected' });
            } else {
              await manager.stopSpeaking(interaction.guildId, interaction.user.id);
            }
          });
        }
        if (access === 'success reply failed twice' || access === 'success reply was retried') {
          interaction.editReply.mockRejectedValueOnce(new Error('Synthetic reply failure'));
          if (access === 'success reply failed twice') {
            interaction.editReply.mockRejectedValueOnce(new Error('Synthetic retry failure'));
          }
        }
        if (access === 'speech in another channel') {
          await manager.joinChannel({
            id: 'other-channel',
            guild: interaction.member.voice.channel.guild
          } as never);
          activity.length = 0;
        }
        await new SpeakCommand(mockAdminDb, quota, journal).execute(interaction as never);
        if (
          access === 'left while replying' ||
          access === 'session ended while replying' ||
          access === 'connection dropped while replying'
        ) {
          expect(interaction.editReply).toHaveBeenCalledTimes(2);
          expect(interaction._getReplies()).toContainEqual({
            content: expect.stringContaining('The voice session ended')
          });
          expect(sendGreeting).not.toHaveBeenCalled();
          expect(record.mock.calls).toEqual([['voice-key', 1, true]]);
          expect(manager.hasSession(interaction.guildId)).toBe(false);
          return;
        }
        if (access === 'provider rejected the connection') {
          expect(sendGreeting).not.toHaveBeenCalled();
          expect(record.mock.calls).toEqual([['voice-key', 1, true]]);
          expect(cancel).not.toHaveBeenCalled();
          return;
        }
        if (access === 'success reply failed twice') {
          expect(interaction.editReply).toHaveBeenCalledTimes(2);
          expect(sendGreeting).not.toHaveBeenCalled();
          expect(record.mock.calls).toEqual([['voice-key', 1, true]]);
          expect(manager.hasSession(interaction.guildId)).toBe(false);
          return;
        }
        if (access === 'success reply was retried') {
          expect(interaction.editReply).toHaveBeenCalledTimes(2);
          expect(sendGreeting).toHaveBeenCalledTimes(1);
          expect(record).not.toHaveBeenCalled();
          expect(manager.isUserSpeaking(interaction.guildId, interaction.user.id)).toBe(true);
          return;
        }
        if (
          access === 'speech in another channel' ||
          access === 'other request joined during reservation'
        ) {
          expect(activity).toEqual(
            access === 'speech in another channel'
              ? ['journal', 'reserve', 'begin']
              : ['journal', 'reserve', 'join', 'begin']
          );
          expect(manager.hasSession(interaction.guildId)).toBe(true);
          expect(releaseUnattemptedQuota).toHaveBeenCalledTimes(1);
          expect(cancel).toHaveBeenCalledWith('voice-key');
          expect(flush).toHaveBeenCalledTimes(1);
          expect(record).not.toHaveBeenCalled();
          expect(interaction._getReplies()).toContainEqual({
            content:
              'A voice conversation is already active in another channel. Join that channel or wait for it to end.'
          });
          return;
        }
        if (access === 'left during reservation' || access === 'self-muted during reservation') {
          expect(activity).toEqual(['journal', 'reserve', 'begin']);
          expect(voiceSessionManager.startSpeaking).not.toHaveBeenCalled();
          expect(manager.hasSession(interaction.guildId)).toBe(false);
          expect(releaseUnattemptedQuota).toHaveBeenCalledTimes(1);
          expect(record).not.toHaveBeenCalled();
          expect(interaction._getReplies()).toContainEqual({
            content:
              access === 'self-muted during reservation'
                ? 'Unmute and undeafen yourself in Discord before using /speak.'
                : 'Join the selected voice channel with View Channel, Connect, and Speak permissions first.'
          });
          return;
        }
        if (access === 'left during join') {
          expect(activity).toEqual(['journal', 'reserve', 'begin', 'join']);
          expect(voiceSessionManager.startSpeaking).not.toHaveBeenCalled();
          expect(releaseUnattemptedQuota).toHaveBeenCalledTimes(1);
          expect(record).not.toHaveBeenCalled();
          expect(manager.hasSession(interaction.guildId)).toBe(false);
          return;
        }
        if (access === 'left during connection') {
          expect(activity).toEqual([
            'journal',
            'reserve',
            'begin',
            'join',
            'attempt',
            'authorize',
            'connect'
          ]);
          expect(attachConnection).not.toHaveBeenCalled();
          expect(sendGreeting).not.toHaveBeenCalled();
          expect(record.mock.calls).toEqual([['voice-key', 1, true]]);
          expect(cancel).not.toHaveBeenCalled();
          expect(manager.hasSession(interaction.guildId)).toBe(false);
          return;
        }
        if (access !== 'allowed') {
          expect(activity).toEqual(['journal', 'reserve', 'begin', 'join', 'attempt']);
          expect(cancel).toHaveBeenCalledWith('voice-key');
          expect(record).not.toHaveBeenCalled();
          if (access === 'bot muted before authorization') {
            expect(interaction._getReplies()).toContainEqual({
              content: expect.stringContaining('must be unmuted and undeafened')
            });
          }
          return;
        }
        expect(activity).toEqual([
          'journal',
          'reserve',
          'begin',
          'join',
          'attempt',
          'authorize',
          'connect'
        ]);
        expect(cancel).not.toHaveBeenCalled();
        expect(record).not.toHaveBeenCalled();
        await new StopSpeakingCommand().execute(interaction as never);
        expect(record.mock.calls).toEqual([['voice-key', 1, true]]);
        expect(interaction._getReplies()).toContainEqual({
          content: 'Voice session ended. Silo has left the voice channel.',
          ephemeral: false
        });
      } finally {
        await manager.leaveGuild(interaction.guildId);
        for (const spy of spies) spy.mockRestore();
        if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = priorKey;
      }
    });

    test('rejects when user is not in voice channel', async () => {
      const mockMember = {
        id: '111222333',
        permissions: { has: () => true },
        roles: { cache: new Map() },
        voice: { channel: null }
      };

      const interaction = createMockInteraction({
        member: mockMember as any
      });

      await command.execute(interaction as any);

      const reply = interaction._getReplies()[0];
      expect((reply as { content: string }).content).toContain('voice channel');
    });

    test('rejects invalid channel types', async () => {
      const mockVoiceChannel = {
        id: 'voice123',
        name: 'General',
        guild: { id: 'guild123' },
        type: 0, // GuildText - invalid for voice
        permissionsFor: () => ({ has: () => true })
      };

      const mockMember = {
        id: '111222333',
        permissions: { has: () => true },
        roles: { cache: new Map() },
        voice: { channel: mockVoiceChannel }
      };

      const interaction = createMockInteraction({
        member: mockMember as any
      });

      await command.execute(interaction as any);

      const reply = interaction._getReplies()[0];
      expect((reply as { content: string }).content).toContain('voice channel');
    });
  });
});
