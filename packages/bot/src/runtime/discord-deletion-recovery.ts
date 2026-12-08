import type { Database } from 'bun:sqlite';
import { localJournalPath, openLocalQuotaJournal } from '../database/local-quota-journal';
import { SnowflakeUtil } from 'discord.js';
import type { CommunityMemoryStore } from '../database/community-memory';
import type { PostgresAdapter } from '../database/postgres';

const REPLAY_LIMIT = 100;

type PendingDeletion = Awaited<
  ReturnType<PostgresAdapter['listPendingDiscordMessageDeletions']>
>[number];

export function openDeletionJournal(applicationId: string, databaseId: string, directory?: string) {
  const journal = openLocalQuotaJournal(
    localJournalPath(applicationId, databaseId, 'deletions-', directory)
  );
  try {
    journal.exec(`PRAGMA max_page_count = 16384; PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS pending (guild TEXT NOT NULL, channel TEXT NOT NULL, message TEXT NOT NULL,
      UNIQUE(guild, channel, message))`);
    return journal;
  } catch (error) {
    journal.close();
    throw error;
  }
}

export class DiscordDeletionRecovery {
  private stopped = false;
  private localCursor = 0;
  private cursor: PendingDeletion | undefined;
  private reconciling = false;

  constructor(
    private readonly db: Pick<
      PostgresAdapter,
      | 'stageDiscordMessageDeletions'
      | 'listPendingDiscordMessageDeletions'
      | 'forgetConversationMessages'
    >,
    private readonly community: Pick<CommunityMemoryStore, 'forgetSource'>,
    private readonly allows: (guildId: string) => boolean,
    private readonly verifyLease: () => Promise<boolean>,
    private readonly onFailure: (error: unknown) => void,
    private readonly journal: Database
  ) {}

  async deleteMessages(guildId: string, channelId: string, ids: string[]) {
    if (this.stopped || !ids.length || !this.allows(guildId)) return;
    // Commit before the first await: even the leadership check needs PostgreSQL.
    try {
      this.journal
        .query('INSERT OR IGNORE INTO pending SELECT ?, ?, value FROM json_each(?)')
        .run(guildId, channelId, JSON.stringify(ids));
    } catch (error) {
      this.onFailure(error);
    }
    try {
      if (await this.verifyLease()) await this.stageAndDelete(guildId, channelId, ids);
    } catch (error) {
      this.onFailure(error);
    }
  }

  async reconcile(guildId?: string) {
    if (this.stopped || this.reconciling) return;
    this.reconciling = true;
    try {
      if (!(await this.verifyLease())) return;
      if (this.stopped) return;
      const local = this.journal
        .query<
          { rowid: number; guild: string; channel: string; message: string },
          [number, string | null, string | null, number]
        >(
          'SELECT rowid, guild, channel, message FROM pending WHERE rowid > ? AND (? IS NULL OR guild = ?) ORDER BY rowid LIMIT ?'
        )
        .all(this.localCursor, guildId ?? null, guildId ?? null, REPLAY_LIMIT);
      this.localCursor = local.length === REPLAY_LIMIT ? local[local.length - 1]!.rowid : 0;
      for (const row of local) {
        await this.stageAndDelete(row.guild, row.channel, [row.message]).catch(this.onFailure);
      }
      if (!(await this.verifyLease())) return;
      const rows = await this.db.listPendingDiscordMessageDeletions(guildId, this.cursor);
      this.cursor = rows.at(-1);
      for (const row of rows) {
        await this.complete(
          row.guild_id,
          row.channel_id,
          row.conversation_pending ? [row.message_id] : [],
          row.community_pending ? [row.message_id] : []
        );
      }
    } catch (error) {
      this.onFailure(error);
    } finally {
      this.reconciling = false;
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.journal.close();
  }

  private async stageAndDelete(guildId: string, channelId: string, ids: string[]) {
    if (this.stopped || !this.allows(guildId)) return;
    const staged = await this.db.stageDiscordMessageDeletions(guildId, channelId, ids);
    if (this.stopped) return;
    this.journal
      .query(
        'DELETE FROM pending WHERE guild = ? AND channel = ? AND message IN (SELECT value FROM json_each(?))'
      )
      .run(guildId, channelId, JSON.stringify(ids));
    if (!this.journal.query('SELECT 1 FROM pending LIMIT 1').get()) {
      this.journal.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    await this.complete(guildId, channelId, staged, staged);
  }

  private async complete(
    guildId: string,
    channelId: string,
    conversationIds: string[],
    communityIds: string[]
  ) {
    if (this.stopped || !this.allows(guildId)) return;
    const conversation = conversationIds.length
      ? this.db
          .forgetConversationMessages(guildId, channelId, conversationIds)
          .catch(this.onFailure)
      : undefined;
    for (const messageId of communityIds) {
      if (!this.allows(guildId)) break;
      await this.community
        .forgetSource({
          guildId,
          channelId,
          messageId,
          createdAt: new Date(SnowflakeUtil.timestampFrom(messageId))
        })
        .catch(this.onFailure);
    }
    await conversation;
  }
}
