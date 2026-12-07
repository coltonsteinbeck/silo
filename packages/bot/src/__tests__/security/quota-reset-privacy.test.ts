import { expect, mock, test } from 'bun:test';
import { inactivityScheduler } from '../../security/inactivity-scheduler';

test.each([true, false])(
  'daily quota reset uses only the target member DM (deliverable %s)',
  async deliverable => {
    const send = mock(async () => {
      if (!deliverable) throw new Error('DM unavailable');
    });
    const publicFallback = mock(() => {
      throw new Error('unexpected channel access');
    });
    const fetchMember = mock(async () => ({ permissions: { has: () => false }, send }));
    const fetchGuild = mock(async () => ({
      members: { fetch: fetchMember },
      channels: { fetch: publicFallback, cache: { get: publicFallback } }
    }));
    const query = mock(async (sql: string) => {
      if (sql.includes('get_users_needing_reset_notification'))
        return {
          rows: [
            { guild_id: 'g', user_id: 'target', channel_id: 'public', exhausted_at: new Date() }
          ]
        };
      if (sql.includes('get_role_tier_quota'))
        return { rows: [{ text_tokens: 17, images: 3, voice_minutes: 9 }] };
      return { rows: [] };
    });
    const scheduler = Object.create(inactivityScheduler) as typeof inactivityScheduler;
    Object.assign(scheduler, {
      client: { guilds: { fetch: fetchGuild }, channels: { fetch: publicFallback } },
      pool: { query }
    });
    const result = await scheduler.processQuotaResetNotifications();
    expect(result).toEqual(deliverable ? { sent: 1, failed: 0 } : { sent: 0, failed: 1 });
    expect(fetchGuild).toHaveBeenCalledWith('g');
    expect(fetchMember).toHaveBeenCalledWith('target');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      embeds: [expect.anything()],
      allowedMentions: { parse: [] }
    });
    expect(publicFallback).not.toHaveBeenCalled();
  }
);
