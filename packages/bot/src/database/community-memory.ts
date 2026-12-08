import { setImmediate as yieldToEvents } from 'node:timers/promises';
import type { Pool } from 'pg';

type SourceKey = {
  guildId: string;
  channelId: string;
  messageId: string;
  createdAt: Date;
};

type SourceMessage = SourceKey & {
  authorId: string;
  revision: Date;
  body: string;
};

export class CommunityMemoryStore {
  constructor(private readonly pool: Pick<Pool, 'query' | 'connect'>) {}

  async setChannel(
    guildId: string,
    channelId: string,
    mode: 'off' | 'manual' | 'automatic',
    onlyIfNew = false
  ) {
    if (mode === 'off') {
      await this.pool.query(
        'DELETE FROM app_private.community_memory_channels WHERE guild_id = $1 AND channel_id = $2',
        [guildId, channelId]
      );
      return;
    }
    const result = await this.pool.query(
      `INSERT INTO app_private.community_memory_channels (guild_id, channel_id, automatic)
       VALUES ($1, $2, $3)
       ON CONFLICT (guild_id, channel_id) DO ${onlyIfNew ? 'NOTHING' : 'UPDATE SET automatic = EXCLUDED.automatic'}`,
      [guildId, channelId, mode === 'automatic']
    );
    return result.rowCount === 1;
  }

  async setConsent(guildId: string, authorId: string, enabled: boolean) {
    // Serialize with permanent guild removal. Older installations may have configured channels before the registry entry.
    const present = `EXISTS (SELECT FROM public.guild_registry WHERE guild_id=$1 FOR KEY SHARE)
      OR EXISTS (SELECT FROM app_private.community_memory_channels WHERE guild_id=$1 FOR KEY SHARE)`;
    if (enabled) {
      await this.pool.query(
        `INSERT INTO app_private.community_memory_consent AS consent (guild_id, author_id)
         SELECT $1, $2 WHERE ${present}
         ON CONFLICT (guild_id, author_id) DO UPDATE SET consented_at = EXCLUDED.consented_at
         WHERE consent.consented_at = 'infinity'`,
        [guildId, authorId]
      );
      return;
    }

    // An infinite eligibility cutoff blocks all messages, including on older releases.
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO app_private.community_memory_consent (guild_id, author_id, consented_at)
         SELECT $1, $2, 'infinity'::timestamptz WHERE ${present}
           OR EXISTS (SELECT FROM public.guild_waitlist WHERE guild_id=$1 AND status <> 'joined' FOR KEY SHARE)
         ON CONFLICT (guild_id, author_id) DO UPDATE SET consented_at = EXCLUDED.consented_at`,
        [guildId, authorId]
      );
      // Capture holds a shared lock on the same row. Delete after obtaining its update lock.
      await client.query(
        'DELETE FROM app_private.community_memory_sources WHERE guild_id = $1 AND author_id = $2',
        [guildId, authorId]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async captureMode(source: SourceKey, authorId: string, editing: boolean) {
    const result = await this.pool.query<{ mode: 'automatic' | 'manual' | null }>(
      `SELECT CASE WHEN $5 AND EXISTS (
            SELECT 1 FROM app_private.community_memory_sources source
            WHERE source.guild_id = $1 AND source.channel_id = $2 AND source.message_id = $3
              AND source.author_id = $4 AND source.expires_at > now()
          ) THEN 'manual'
          WHEN NOT $5 AND channel.automatic THEN 'automatic' END AS mode
       FROM app_private.community_memory_channels channel
       LEFT JOIN app_private.community_memory_consent consent
         ON consent.guild_id = channel.guild_id AND consent.author_id = $4
       WHERE channel.guild_id = $1 AND channel.channel_id = $2
         AND $6::timestamptz >= greatest(channel.enabled_at, consent.consented_at)`,
      [source.guildId, source.channelId, source.messageId, authorId, editing, source.createdAt]
    );
    return result.rows[0]?.mode ?? null;
  }

  async channelEnabled(guildId: string, channelId: string): Promise<boolean> {
    const result = await this.pool.query(
      'SELECT 1 FROM app_private.community_memory_channels WHERE guild_id = $1 AND channel_id = $2',
      [guildId, channelId]
    );
    return result.rowCount === 1;
  }

  async capture(message: SourceMessage, mode: 'manual' | 'automatic'): Promise<boolean> {
    const body = message.body.trim();
    if (!body || body.length > 2000) return false;
    // Implicit participation has no author cutoff. It never replaces an explicit preference.
    await this.pool.query(
      `INSERT INTO app_private.community_memory_consent (guild_id, author_id, consented_at)
       SELECT $1, $3, '-infinity'
       FROM app_private.community_memory_channels
       WHERE guild_id = $1 AND channel_id = $2 AND ($5 = 'manual' OR automatic)
         AND $4::timestamptz >= enabled_at
         AND $4::timestamptz BETWEEN now() - interval '720 hours' AND now()
       ON CONFLICT DO NOTHING`,
      [message.guildId, message.channelId, message.authorId, message.createdAt, mode]
    );
    const result = await this.pool.query(
      `INSERT INTO app_private.community_memory_sources AS existing
         (guild_id, channel_id, message_id, author_id, body, source_created_at, source_revision, expires_at)
       SELECT $1, $2, $3, $4, $5, $6::timestamptz, $7, $6::timestamptz + interval '720 hours'
       FROM app_private.community_memory_channels channel
       JOIN app_private.community_memory_consent consent
         ON consent.guild_id = channel.guild_id AND consent.author_id = $4
       WHERE channel.guild_id = $1 AND channel.channel_id = $2
         AND ($8 = 'manual' OR channel.automatic)
         AND $6::timestamptz >= greatest(channel.enabled_at, consent.consented_at)
         AND $6::timestamptz BETWEEN now() - interval '720 hours' AND now()
       FOR SHARE OF channel, consent
       ON CONFLICT (guild_id, channel_id, message_id) DO UPDATE SET
         body = EXCLUDED.body, source_revision = EXCLUDED.source_revision
       WHERE existing.author_id = EXCLUDED.author_id
         AND existing.source_revision < EXCLUDED.source_revision`,
      [
        message.guildId,
        message.channelId,
        message.messageId,
        message.authorId,
        body,
        message.createdAt,
        message.revision,
        mode
      ]
    );
    return result.rowCount === 1;
  }

  async clearRevision(source: SourceKey, revision: Date) {
    await this.pool.query(
      `UPDATE app_private.community_memory_sources SET body = NULL, source_revision = $4
       WHERE guild_id = $1 AND channel_id = $2 AND message_id = $3
         AND author_id IS NOT NULL AND source_revision <= $4`,
      [source.guildId, source.channelId, source.messageId, revision]
    );
  }

  async forgetSource(source: SourceKey) {
    // Retain only the key until the source could no longer be admitted.
    await this.pool.query(
      `WITH forgotten AS (
         INSERT INTO app_private.community_memory_sources
           (guild_id, channel_id, message_id, source_created_at, source_revision, expires_at)
         SELECT $1, $2, $3, $4::timestamptz, $4::timestamptz, $4::timestamptz + interval '720 hours'
         FROM app_private.community_memory_channels WHERE guild_id = $1 AND channel_id = $2
           AND $4::timestamptz BETWEEN now() - interval '720 hours' AND now()
         ON CONFLICT (guild_id, channel_id, message_id) DO UPDATE SET author_id = NULL, body = NULL
       )
       UPDATE app_private.conversation_message_deletions SET community_pending = false
       WHERE guild_id = $1 AND channel_id = $2 AND message_id = $3 AND community_pending`,
      [source.guildId, source.channelId, source.messageId, source.createdAt]
    );
  }

  async searchSourceIds(guildId: string, channelId: string, query: string) {
    const search = query.trim().slice(0, 200);
    if (!search) return [];
    // The caller fetches source messages and revalidates permissions before disclosure.
    const result = await this.pool.query<{ message_id: string; source_revision: Date }>(
      `SELECT message_id, source_revision
       FROM app_private.community_memory_sources
       WHERE guild_id = $1 AND channel_id = $2 AND expires_at > now()
         AND to_tsvector('simple', body) @@ websearch_to_tsquery('simple', $3)
       ORDER BY source_created_at DESC, message_id DESC
       LIMIT 10`,
      [guildId, channelId, search]
    );
    return result.rows;
  }

  async purgeExpired(guildId?: string, accepting = () => true): Promise<number> {
    const batchSize = 250;
    let total = 0;
    while (accepting()) {
      const result = await this.pool.query(
        `DELETE FROM app_private.community_memory_sources
       WHERE (guild_id, channel_id, message_id) IN (
         SELECT guild_id, channel_id, message_id
         FROM app_private.community_memory_sources
         WHERE expires_at <= now() AND ($1::text IS NULL OR guild_id = $1) ORDER BY expires_at
         LIMIT $2 FOR UPDATE SKIP LOCKED
       )`,
        [guildId ?? null, batchSize]
      );
      const deleted = result.rowCount ?? 0;
      total += deleted;
      if (deleted < batchSize) break;
      await yieldToEvents();
    }
    return total;
  }
}
