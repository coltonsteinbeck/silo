/**
 * Guild Manager
 *
 * Handles guild onboarding, waitlist management, and eviction logic.
 * Respects deployment mode (hosted vs self-hosted) for guild limits.
 */

import {
  Client,
  Guild,
  TextChannel,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder
} from 'discord.js';
import { Pool, type PoolClient } from 'pg';
import { logger } from '@silo/core';
import { deploymentDetector } from './deployment';

export interface GuildInfo {
  guildId: string;
  guildName: string;
  ownerId: string;
  memberCount: number;
  warningChannelId: string | null;
}

export interface WaitlistEntry {
  guildId: string;
  guildName: string;
  ownerId: string;
  memberCount: number;
  position: number;
}

export interface JoinResult {
  success: boolean;
  action: 'joined' | 'waitlisted' | 'self-hosted' | 'error';
  message: string;
  waitlistPosition?: number;
}

function* startupBatches(guilds: Iterable<Guild>) {
  let batch: Guild[] = [];
  for (const guild of guilds) {
    batch.push(guild);
    if (batch.length === 100) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

class GuildManager {
  private client: Client | null = null;
  private pool: Pool | null = null;

  /**
   * Initialize with database pool and Discord client
   */
  init(pool: Pool, client: Client): void {
    this.pool = pool;
    this.client = client;
  }

  /**
   * Set the Discord client reference
   */
  setClient(client: Client): void {
    this.client = client;
  }

  /**
   * Set the database pool
   */
  setPool(pool: Pool): void {
    this.pool = pool;
  }

  /**
   * Execute a query with type safety
   */
  private async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (!this.pool) {
      throw new Error('GuildManager not initialized - call init() first');
    }
    const result = await this.pool.query(sql, params);
    return result.rows as T[];
  }

  /**
   * Find the best channel to send warnings to
   * Priority: System channel > First text channel (by position)
   */
  async findWarningChannel(guild: Guild): Promise<TextChannel | null> {
    // Fetch channels if cache is empty (common on initial join)
    if (guild.channels.cache.size === 0) {
      try {
        logger.info(`Fetching channels for ${guild.name} (cache was empty)`);
        await guild.channels.fetch();
      } catch (error) {
        logger.error(`Could not fetch channels for ${guild.name}:`, error);
      }
    }

    // Ensure we have the bot member - may not be cached on initial join
    let botMember = guild.members.me;
    if (!botMember) {
      try {
        botMember = await guild.members.fetchMe();
      } catch (error) {
        logger.error(`Could not fetch bot member for ${guild.name}:`, error);
        // Fall back to just returning first available text channel
        const textChannels = guild.channels.cache
          .filter(c => c.type === ChannelType.GuildText)
          .sort((a, b) => a.position - b.position);

        if (textChannels.size > 0) {
          return textChannels.first() as TextChannel;
        }
        return null;
      }
    }

    // Try system channel first
    if (guild.systemChannel && guild.systemChannel.type === ChannelType.GuildText) {
      const perms = guild.systemChannel.permissionsFor(botMember);
      if (perms?.has(['SendMessages', 'ViewChannel'])) {
        return guild.systemChannel;
      }
    }

    // Fall back to first text channel by position
    const textChannels = guild.channels.cache
      .filter(c => c.type === ChannelType.GuildText)
      .sort((a, b) => a.position - b.position);

    logger.info(`Found ${textChannels.size} text channels in ${guild.name}`);

    for (const [, channel] of textChannels) {
      const textChannel = channel as TextChannel;
      const perms = textChannel.permissionsFor(botMember);
      if (perms?.has(['SendMessages', 'ViewChannel'])) {
        return textChannel;
      }
    }

    // Last resort: return first text channel without permission check
    if (textChannels.size > 0) {
      logger.warn(
        `No channels with verified permissions in ${guild.name}, trying first text channel`
      );
      return textChannels.first() as TextChannel;
    }

    logger.error(`No text channels found in ${guild.name}`);
    return null;
  }

  /**
   * Get the count of active hosted guilds from database
   */
  async getActiveGuildCount(): Promise<number> {
    const result = await this.query<{ count: number }>(
      `SELECT get_active_hosted_guild_count() as count`
    );
    return result[0]?.count ?? 0;
  }

  /**
   * Main entry point for guild join handling
   */
  async handleGuildJoin(guild: Guild): Promise<JoinResult> {
    const config = deploymentDetector.getConfig();
    const guildInfo = await this.extractGuildInfo(guild);

    // Non-production: Always allow (development or self-hosted)
    if (config.isSelfHosted) {
      await this.registerGuild(guildInfo, 'self-hosted');
      const modeLabel = config.isDevelopment ? 'development' : 'self-hosted';

      // Send welcome message (don't await to not block the response)
      this.sendWelcomeMessage(guild).catch(err => {
        logger.error(`[Welcome] Error sending welcome message:`, err);
      });

      return {
        success: true,
        action: 'self-hosted',
        message: `Guild registered (${modeLabel} mode - unlimited guilds)`
      };
    }

    // Hosted mode: Check capacity
    if (await this.registerGuild(guildInfo, 'hosted')) {
      // Send welcome message (don't await to not block the response)
      this.sendWelcomeMessage(guild).catch(err => {
        logger.error(`[Welcome] Error sending welcome message:`, err);
      });

      return {
        success: true,
        action: 'joined',
        message: 'Guild registered successfully!'
      };
    }

    // At capacity: Add to waitlist
    const position = await this.addToWaitlist(guildInfo);
    if (position === null) {
      return { success: true, action: 'joined', message: 'Guild already registered.' };
    }

    // Send waitlist notification to the guild
    await this.sendWaitlistNotification(guild, position);

    return {
      success: false,
      action: 'waitlisted',
      message: `Added to waitlist at position #${position}`,
      waitlistPosition: position
    };
  }

  /**
   * Extract guild info from Discord guild object
   */
  private async extractGuildInfo(guild: Guild): Promise<GuildInfo> {
    const warningChannel = await this.findWarningChannel(guild);
    return {
      guildId: guild.id,
      guildName: guild.name,
      ownerId: guild.ownerId,
      memberCount: guild.memberCount,
      warningChannelId: warningChannel?.id ?? null
    };
  }

  /**
   * Register a guild in the database
   */
  async registerGuild(
    info: GuildInfo,
    mode: 'hosted' | 'self-hosted',
    promotion = false
  ): Promise<boolean> {
    return this.withAdmissionTransaction(mode, async client => {
      if (mode === 'hosted') {
        const capacity = await client.query(
          `SELECT (EXISTS (SELECT 1 FROM guild_registry WHERE guild_id = $1 AND is_active AND deployment_mode = 'hosted')
            OR get_active_hosted_guild_count() < $2) AS available`,
          [info.guildId, deploymentDetector.getConfig().maxGuilds]
        );
        if (!capacity.rows[0]?.available) return false;
        if (promotion) {
          const claim = await client.query(
            "UPDATE guild_waitlist SET status = 'joined' WHERE guild_id = $1 AND status = 'notified' AND expires_at > NOW() RETURNING guild_id",
            [info.guildId]
          );
          if (!claim.rowCount) return false;
        } else {
          const waiting = await client.query(
            "SELECT 1 FROM guild_waitlist WHERE guild_id = $1 AND status IN ('waiting', 'notified')",
            [info.guildId]
          );
          if (waiting.rowCount) return false;
        }
      }
      await client.query(
        `INSERT INTO guild_registry (guild_id, guild_name, owner_id, member_count, warning_channel_id, deployment_mode)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (guild_id) DO UPDATE SET
                guild_name = EXCLUDED.guild_name,
                deployment_mode = EXCLUDED.deployment_mode,
                owner_id = EXCLUDED.owner_id,
                member_count = EXCLUDED.member_count,
                warning_channel_id = EXCLUDED.warning_channel_id,
                is_active = true,
                last_activity_at = NOW(),
                deactivated_at = NULL,
                scheduled_deletion_at = NULL,
                deactivation_reason = NULL`,
        [info.guildId, info.guildName, info.ownerId, info.memberCount, info.warningChannelId, mode]
      );
      return true;
    });
  }

  private async withAdmissionTransaction<T>(
    mode: 'hosted' | 'self-hosted',
    run: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    if (!this.pool) throw new Error('Guild manager is unavailable');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (mode === 'hosted') {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('silo-hosted-guild-admission'))");
      }
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async admitsGuild(guildId: string, { reactivateInactive = false } = {}): Promise<boolean> {
    const config = deploymentDetector.getConfig();
    if (config.isSelfHosted) return true;
    const notWaitlisted =
      "NOT EXISTS (SELECT 1 FROM guild_waitlist w WHERE w.guild_id = g.guild_id AND w.status IN ('waiting', 'notified'))";
    const eligibleInactive = `g.guild_id = $1 AND NOT g.is_active AND g.deployment_mode = 'hosted'
      AND g.deactivation_reason = 'inactivity' AND ${notWaitlisted}`;
    const statusQuery = `SELECT EXISTS (
      SELECT 1 FROM (
        SELECT g.guild_id FROM guild_registry g
         WHERE g.is_active AND g.deployment_mode = 'hosted' AND ${notWaitlisted}
         ORDER BY g.joined_at, g.guild_id LIMIT $2
      ) admitted WHERE guild_id = $1
    ) AS active,
      $3::boolean AND EXISTS (SELECT 1 FROM guild_registry g WHERE ${eligibleInactive}) AS inactive`;
    const params = [guildId, config.maxGuilds, reactivateInactive];
    try {
      const [status] = await this.query<{ active: boolean; inactive: boolean }>(
        statusQuery,
        params
      );
      if (status?.active) return true;
      if (!reactivateInactive || !status?.inactive) return false;

      return await this.withAdmissionTransaction('hosted', async client => {
        const updated = await client.query(
          `UPDATE guild_registry g
              SET is_active = true, last_activity_at = NOW(), deactivated_at = NULL,
                  scheduled_deletion_at = NULL, deactivation_reason = NULL
            WHERE ${eligibleInactive} AND get_active_hosted_guild_count() < $2`,
          [guildId, config.maxGuilds]
        );
        if (updated.rowCount) return true;
        // Another command for this guild can win reactivation while we wait for the lock.
        const current = await client.query<{ active: boolean }>(statusQuery, params);
        return current.rows[0]?.active === true;
      });
    } catch {
      return false;
    }
  }

  /**
   * Add guild to FIFO waitlist
   */
  async addToWaitlist(info: GuildInfo): Promise<number | null> {
    return this.withAdmissionTransaction('hosted', async client => {
      const active = await client.query(
        `SELECT 1 FROM guild_registry g
          WHERE g.guild_id = $1 AND g.is_active AND g.deployment_mode = 'hosted'
            AND NOT EXISTS (SELECT 1 FROM guild_waitlist w WHERE w.guild_id = g.guild_id AND w.status IN ('waiting', 'notified'))`,
        [info.guildId]
      );
      if (active.rowCount) return null;

      await client.query(
        `INSERT INTO guild_waitlist (guild_id, guild_name, owner_id, member_count)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT (guild_id) DO UPDATE SET
                  guild_name = EXCLUDED.guild_name,
                  owner_id = EXCLUDED.owner_id,
                  member_count = EXCLUDED.member_count,
                  status = CASE WHEN guild_waitlist.status = 'notified' AND guild_waitlist.expires_at > NOW() THEN 'notified' ELSE 'waiting' END`,
        [info.guildId, info.guildName, info.ownerId, info.memberCount]
      );
      const result = await client.query<{ position: number }>(
        `SELECT get_waitlist_position($1) as position`,
        [info.guildId]
      );
      return result.rows[0]?.position ?? 1;
    });
  }

  /**
   * Send welcome message when bot joins a guild
   */
  private async sendWelcomeMessage(guild: Guild): Promise<void> {
    logger.info(`[Welcome] Attempting to send welcome message to ${guild.name}`);

    try {
      const channel = await this.findWarningChannel(guild);
      if (!channel) {
        logger.error(`[Welcome] Could not find a channel to send welcome message in ${guild.name}`);
        return;
      }

      logger.info(`[Welcome] Found channel #${channel.name} in ${guild.name}`);

      const embed = new EmbedBuilder()
        .setTitle('👋 Hello! Silo has joined your server!')
        .setColor(0x5865f2) // Discord blurple
        .setDescription(
          `Thanks for adding **Silo** to **${guild.name}**!\n\n` +
            `I'm an AI-powered bot that can help with conversations, voice chat, image generation, and more.`
        )
        .addFields(
          {
            name: '🚀 Getting Started',
            value:
              '• **@mention me** in any channel to chat\n' +
              '• Use `/speak` to talk with me in voice channels\n' +
              '• Use `/draw <prompt>` to generate images\n' +
              '• Use `/thread` to create AI conversation threads'
          },
          {
            name: '⚙️ Configuration',
            value:
              '• `/config view` - See current settings\n' +
              '• `/config alerts-channel` - Set where I send status updates\n' +
              '• `/admin` - View server dashboard'
          },
          {
            name: '💡 Tips',
            value:
              '• React with 👍/👎 to give feedback on responses\n' +
              '• Use `/memory-set` to teach me things to remember\n' +
              '• Use `/feedback` to report bugs or request features'
          }
        )
        .setFooter({ text: 'Silo AI Bot • Use /help for more commands' })
        .setTimestamp();

      await channel.send({ embeds: [embed] });
      logger.info(`[Welcome] Sent welcome message to ${guild.name} in #${channel.name}`);
    } catch (error) {
      logger.error(`[Welcome] Failed to send welcome message to ${guild.name}:`, error);
    }
  }

  /**
   * Send waitlist notification to guild with self-host option
   */
  private async sendWaitlistNotification(guild: Guild, position: number): Promise<void> {
    const channel = await this.findWarningChannel(guild);
    if (!channel) return;

    const embed = new EmbedBuilder()
      .setTitle('⏳ Added to Waitlist')
      .setColor(0xffa500) // Orange
      .setDescription(
        `Thank you for adding Silo to your server!\n\n` +
          `Due to high demand, we've reached our current capacity of **5 active guilds**. ` +
          `Your server has been added to our waitlist.`
      )
      .addFields(
        { name: 'Your Position', value: `#${position}`, inline: true },
        { name: 'Estimated Wait', value: 'Varies by activity', inline: true },
        { name: '\u200b', value: '\u200b', inline: true },
        {
          name: 'What happens next?',
          value:
            "When a spot opens up, we'll send a notification here. You'll have **48 hours** to activate your slot."
        },
        {
          name: "🖥️ Can't wait?",
          value:
            'You can self-host Silo with your own database for unlimited guilds!\n' +
            'Check the repository README for self-hosting instructions.'
        }
      )
      .setFooter({ text: 'Silo AI Bot • Waitlist System' })
      .setTimestamp();

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('waitlist_check_position')
        .setLabel('Check Position')
        .setStyle(ButtonStyle.Primary)
        .setEmoji('📊')
    );

    try {
      await channel.send({ embeds: [embed], components: [row] });
    } catch (error) {
      logger.error(`Failed to send waitlist notification to ${guild.name}:`, error);
    }
  }

  /**
   * Handle guild leave/kick
   */
  async handleGuildLeave(guildId: string): Promise<void> {
    await this.withAdmissionTransaction('hosted', async client => {
      await client.query("SELECT deactivate_guild($1, 'left')", [guildId]);
      const removed = await client.query('DELETE FROM guild_waitlist WHERE guild_id=$1', [guildId]);
      if (removed.rowCount) {
        await client.query(
          `DELETE FROM app_private.community_memory_consent WHERE guild_id=$1
           AND NOT EXISTS (SELECT FROM guild_registry WHERE guild_id=$1)
           AND NOT EXISTS (SELECT FROM app_private.community_memory_channels WHERE guild_id=$1)`,
          [guildId]
        );
      }
    });

    // Try to promote next from waitlist
    await this.promoteFromWaitlist();
  }

  async deleteGuildDataIfDue(guildId: string): Promise<boolean> {
    return this.withAdmissionTransaction('hosted', async client => {
      const due = await client.query(
        `SELECT 1 FROM guild_registry
          WHERE guild_id = $1 AND NOT is_active AND scheduled_deletion_at <= statement_timestamp()
          FOR UPDATE`,
        [guildId]
      );
      if (!due.rowCount) return false;
      await client.query('SELECT delete_guild_data($1)', [guildId]);
      return true;
    });
  }

  /**
   * Evict a guild due to inactivity
   */
  async evictGuild(guildId: string, sendNotification: boolean = true): Promise<void> {
    if (sendNotification && this.client) {
      try {
        const guild = await this.client.guilds.fetch(guildId);
        const channel = await this.findWarningChannel(guild);

        if (channel) {
          const embed = new EmbedBuilder()
            .setTitle('👋 Silo Deactivated')
            .setColor(0xff0000) // Red
            .setDescription(
              `Due to **30 days of inactivity**, Silo has been deactivated on this server.\n\n` +
                `Your data will be retained for **30 days** in case you want to return.`
            )
            .addFields(
              {
                name: 'Want to return?',
                value: 'Use a Silo command to return when a hosted slot is available.'
              },
              {
                name: 'Data retention',
                value:
                  "Your memories and preferences are saved for 30 days. After that, they'll be permanently deleted."
              }
            )
            .setFooter({ text: 'Silo AI Bot • Inactivity Eviction' })
            .setTimestamp();

          await channel.send({ embeds: [embed] });
        }
      } catch (error) {
        logger.error(`Failed to send eviction notification to guild ${guildId}:`, error);
      }
    }

    // Mark as inactive in database
    await this.query(`SELECT deactivate_guild($1, 'inactivity')`, [guildId]);

    // Promote next from waitlist
    await this.promoteFromWaitlist();
  }

  /**
   * Promote the next guild from waitlist
   */
  async promoteFromWaitlist(): Promise<WaitlistEntry | null> {
    const result = await this.query<{ guild_id: string; owner_id: string; guild_name: string }>(
      `SELECT * FROM promote_from_waitlist()`
    );

    const promoted = result[0];
    if (!promoted) return null;

    // Send notification to the promoted guild
    if (this.client) {
      try {
        const guild = await this.client.guilds.fetch(promoted.guild_id);
        const channel = await this.findWarningChannel(guild);

        if (channel) {
          const embed = new EmbedBuilder()
            .setTitle('🎉 Your spot is ready!')
            .setColor(0x00ff00) // Green
            .setDescription(
              `Great news! A spot has opened up and **${guild.name}** can now use Silo!\n\n` +
                `You have **48 hours** to activate your slot by using any Silo command.`
            )
            .addFields(
              {
                name: 'How to activate',
                value: 'Simply use any Silo command (like `/ask` or `/chat`) to confirm your spot.'
              },
              {
                name: '⚠️ Important',
                value:
                  "If you don't activate within 48 hours, your spot will go to the next server in line."
              }
            )
            .setFooter({ text: 'Silo AI Bot • Waitlist Promotion' })
            .setTimestamp();

          const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId('waitlist_activate')
              .setLabel('Activate Now')
              .setStyle(ButtonStyle.Success)
              .setEmoji('✅')
          );

          await channel.send({
            content: `<@${guild.ownerId}>`,
            embeds: [embed],
            components: [row]
          });
        }
      } catch (error) {
        logger.error(`Failed to send promotion notification:`, error);
      }
    }

    return {
      guildId: promoted.guild_id,
      guildName: promoted.guild_name,
      ownerId: promoted.owner_id,
      memberCount: 0,
      position: 0
    };
  }

  /**
   * Update activity timestamp for a guild.
   * Uses upsert to auto-register the guild if it's missing from guild_registry,
   * preventing silent no-ops that could cause the inactivity scheduler to
   * eventually evict and delete all guild data.
   */
  async updateActivity(guildId: string): Promise<void> {
    const result = await this.query<{ rows_affected: number }>(
      `WITH updated AS (
        UPDATE guild_registry SET last_activity_at = NOW()
        WHERE guild_id = $1 AND is_active = true
        RETURNING 1
      )
      SELECT COUNT(*)::int AS rows_affected FROM updated`,
      [guildId]
    );

    // If no rows were updated, the guild is missing from the registry — re-register it
    if (
      (result[0]?.rows_affected ?? 0) === 0 &&
      this.client &&
      deploymentDetector.getConfig().isSelfHosted
    ) {
      try {
        const guild = await this.client.guilds.fetch(guildId);
        const info = await this.extractGuildInfo(guild);
        const mode = deploymentDetector.getConfig().isSelfHosted ? 'self-hosted' : 'hosted';
        await this.registerGuild(info, mode);
        logger.info(`[GuildManager] Auto-registered missing guild: ${guild.name} (${guildId})`);
      } catch (error) {
        // Guild may have been deleted or bot was kicked — just log and move on
        logger.warn(`[GuildManager] Could not auto-register guild ${guildId}:`, error);
      }
    }
  }

  /**
   * Ensure all guilds the bot is currently in are registered in guild_registry.
   * Called on startup to prevent the inactivity scheduler from evicting guilds
   * that were never registered (e.g. after a database reset or migration issue).
   */
  async ensureGuildsRegistered(
    guildIds?: readonly string[],
    signal?: AbortSignal
  ): Promise<{ synced: number; skipped: number }> {
    if (!this.client) {
      logger.warn('[GuildManager] Cannot sync guilds — client not set');
      return { synced: 0, skipped: 0 };
    }

    const cache = this.client.guilds.cache;
    const guilds = guildIds
      ? guildIds.map(id => cache.get(id)).filter((guild): guild is Guild => guild !== undefined)
      : cache.values();
    let synced = 0;
    let skipped = 0;

    for (const batch of startupBatches(guilds)) {
      if (signal?.aborted) break;
      const known = new Set<string>();
      if (batch.length > 1) {
        try {
          const rows = await this.query<{ guild_id: string }>(
            'SELECT guild_id FROM guild_registry WHERE guild_id = ANY($1::text[])',
            [batch.map(guild => guild.id)]
          );
          for (const row of rows) known.add(row.guild_id);
        } catch {
          logger.warn('[GuildSync] Registry batch read failed, checking individually');
        }
      }

      for (const guild of batch) {
        if (signal?.aborted) break;
        if (cache.get(guild.id) !== guild) continue;
        if (known.has(guild.id)) {
          skipped++;
          continue;
        }
        try {
          // Only a fresh individual check can lead to registration. Another
          // worker may have registered this guild since the batch lookup.
          const existing = await this.query<{ guild_id: string }>(
            `SELECT guild_id FROM guild_registry WHERE guild_id = $1`,
            [guild.id]
          );

          if (existing.length > 0) {
            skipped++;
            continue;
          }

          // Guild is missing — register it
          if (signal?.aborted) break;
          if (cache.get(guild.id) !== guild) continue;
          const info = await this.extractGuildInfo(guild);
          if (signal?.aborted) break;
          if (cache.get(guild.id) !== guild) continue;
          const mode = deploymentDetector.getConfig().isSelfHosted ? 'self-hosted' : 'hosted';
          if (!(await this.registerGuild(info, mode))) {
            if (!(await this.isOnWaitlist(guild.id))) await this.addToWaitlist(info);
            skipped++;
            continue;
          }
          synced++;
          logger.info(`[GuildSync] Registered missing guild: ${guild.name} (${guild.id})`);
        } catch (error) {
          logger.warn(`[GuildSync] Failed to sync guild ${guild.name}:`, error);
          skipped++;
        }
      }
    }

    return { synced, skipped };
  }

  /**
   * Send inactivity warning to a guild
   */
  async sendInactivityWarning(
    guildId: string,
    daysInactive: number,
    warningChannelId: string | null
  ): Promise<boolean> {
    if (!this.client) return false;

    try {
      const guild = await this.client.guilds.fetch(guildId);
      const channel = warningChannelId
        ? ((await guild.channels.fetch(warningChannelId)) as TextChannel)
        : await this.findWarningChannel(guild);

      if (!channel) return false;

      const daysRemaining = 30 - daysInactive;
      const urgencyColor = daysRemaining <= 2 ? 0xff0000 : daysRemaining <= 3 ? 0xffa500 : 0xffff00;

      const embed = new EmbedBuilder()
        .setTitle('⚠️ Inactivity Warning')
        .setColor(urgencyColor)
        .setDescription(
          `This server hasn't used Silo in **${daysInactive} days**.\n\n` +
            `To keep our limited slots available for active communities, ` +
            `inactive servers are automatically rotated out.`
        )
        .addFields(
          {
            name: 'Days remaining',
            value: `**${daysRemaining}** day${daysRemaining === 1 ? '' : 's'}`,
            inline: true
          },
          {
            name: 'To stay active',
            value: 'Use any Silo command',
            inline: true
          }
        )
        .setFooter({ text: `Warning ${daysInactive - 24}/5 • Silo AI Bot` })
        .setTimestamp();

      if (daysRemaining <= 2) {
        embed.addFields({
          name: '🚨 Final Warning',
          value: 'Your server will be deactivated soon! Use any command now to reset the timer.'
        });
      }

      await channel.send({ embeds: [embed] });

      // Mark warning as sent
      await this.query(`SELECT mark_warning_sent($1)`, [guildId]);

      return true;
    } catch (error) {
      logger.error(`Failed to send inactivity warning to guild ${guildId}:`, error);
      return false;
    }
  }

  /**
   * Get waitlist position for a guild
   */
  async getWaitlistPosition(guildId: string): Promise<number | null> {
    const result = await this.query<{ position: number }>(
      `SELECT get_waitlist_position($1) as position`,
      [guildId]
    );
    return result[0]?.position ?? null;
  }

  /**
   * Check if a guild is on the waitlist
   */
  async isOnWaitlist(guildId: string): Promise<boolean> {
    const result = await this.query<{ exists: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM guild_waitlist WHERE guild_id = $1 AND status IN ('waiting', 'notified')) as exists`,
      [guildId]
    );
    return result[0]?.exists ?? false;
  }

  /**
   * Accept waitlist promotion (guild confirms they want the spot)
   */
  async acceptWaitlistPromotion(guildId: string): Promise<boolean> {
    if (!this.client) return false;
    const guild = await this.client.guilds.fetch(guildId);
    return this.registerGuild(await this.extractGuildInfo(guild), 'hosted', true);
  }
}

// Export singleton instance
export const guildManager = new GuildManager();
