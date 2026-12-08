import { SnowflakeUtil } from 'discord.js';
import type { CommunityMemoryStore } from '../database/community-memory';
import type { PostgresAdapter } from '../database/postgres';

const MAX_UNSTAGED = 1000;
const MAX_DELETION_AGE_MS = 24 * 60 * 60 * 1000;
const REPLAY_LIMIT = 100;

type PendingDeletion = Awaited<
  ReturnType<PostgresAdapter['listPendingDiscordMessageDeletions']>
>[number];

type UnstagedDeletion = {
  guildId: string;
  channelId: string;
  messageId: string;
  queuedAt: number;
};

export class DiscordDeletionRecovery {
  private readonly unstaged = new Map<string, UnstagedDeletion>();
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
    private readonly onUnstagedDiscard: (
      reason: 'capacity' | 'expired' | 'shutdown',
      count: number
    ) => void
  ) {}

  async deleteMessages(guildId: string, channelId: string, ids: string[]) {
    if (ids.length === 0 || !this.allows(guildId) || !(await this.verifyLease())) return;
    await this.stageAndDelete(guildId, channelId, ids);
  }

  async reconcile(guildId?: string) {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      if (!(await this.verifyLease())) return;
      const now = Date.now();
      let expired = 0;
      for (const [key, deletion] of this.unstaged) {
        if (now - deletion.queuedAt < MAX_DELETION_AGE_MS) continue;
        this.unstaged.delete(key);
        expired++;
      }
      if (expired) this.onUnstagedDiscard('expired', expired);
      for (const deletion of [...this.unstaged.values()].slice(0, REPLAY_LIMIT)) {
        await this.stageAndDelete(deletion.guildId, deletion.channelId, [deletion.messageId]);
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
    if (this.unstaged.size) this.onUnstagedDiscard('shutdown', this.unstaged.size);
    this.unstaged.clear();
  }

  private async stageAndDelete(guildId: string, channelId: string, ids: string[]) {
    if (!this.allows(guildId)) return;
    let staged: string[];
    try {
      staged = await this.db.stageDiscordMessageDeletions(guildId, channelId, ids);
    } catch (error) {
      this.onFailure(error);
      if (!this.allows(guildId)) {
        this.onUnstagedDiscard('shutdown', ids.length);
        return;
      }
      let discarded = 0;
      for (const messageId of ids) {
        const key = `${guildId}:${channelId}:${messageId}`;
        const prior = this.unstaged.get(key);
        if (!prior && this.unstaged.size >= MAX_UNSTAGED) {
          discarded++;
          continue;
        }
        this.unstaged.delete(key);
        this.unstaged.set(key, prior ?? { guildId, channelId, messageId, queuedAt: Date.now() });
      }
      if (discarded) this.onUnstagedDiscard('capacity', discarded);
      return;
    }
    for (const id of ids) this.unstaged.delete(`${guildId}:${channelId}:${id}`);
    await this.complete(guildId, channelId, staged, staged);
  }

  private async complete(
    guildId: string,
    channelId: string,
    conversationIds: string[],
    communityIds: string[]
  ) {
    if (!this.allows(guildId)) return;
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
