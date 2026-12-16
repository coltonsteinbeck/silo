/**
 * Health Check Server
 *
 * Lightweight HTTP server for Docker healthchecks and healthchecks.io integration
 */

import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { localJournalPath, openLocalQuotaJournal } from '../database/local-quota-journal';
import { Client, Events, TextChannel } from 'discord.js';
import { PostgresAdapter } from '../database/postgres';
import { AdminAdapter } from '../database/admin-adapter';
import { logger } from '@silo/core';
import { withLangfuseRootTrace } from '../telemetry/langfuse-client';

function recovery(channel: string) {
  return { channel, nonce: randomBytes(12).toString('hex') };
}

interface HealthStatus {
  status: 'healthy' | 'unhealthy';
  timestamp: string;
  uptime: number;
  discord: {
    ready: boolean;
    ping: number;
    guilds: number;
    shards?: number;
  };
  database: {
    connected: boolean;
    responseTime?: number;
  };
  leader: { held: boolean };
}

export class HealthServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private healthchecksUrl: string | null = null;
  private pingInterval: Timer | null = null;
  private discordNotifyInterval: Timer | null = null;
  private resourceSampleInterval: Timer | null = null;
  private adminDb: AdminAdapter | null = null;
  private startTime = Date.now();
  private httpHealth?: { until: number; pending: Promise<HealthStatus> };
  private lastHealthchecksStatus: 'healthy' | 'unhealthy' | null = null;
  private consecutiveUnhealthyChecks = 0;
  private discordConsecutiveUnhealthyChecks = 0;
  private discordOutageAlerted = false;
  private readonly pendingRecovery = new Map<string, ReturnType<typeof recovery> | null>();
  private restored = false;
  private reconnect: 'offline' | 'resumed' | null = null;
  private checkingDiscord = false;
  private hasObservedHealthyCheck = false;
  private readonly healthchecksPingIntervalMs = 60_000;
  private readonly healthchecksStartupGraceMs = 3 * 60_000;
  private readonly healthchecksFailureThreshold = 3;
  private readonly healthchecksRequestTimeoutMs = 5_000;
  private readonly resourceSampleIntervalMs = 5 * 60_000;

  constructor(
    private client: Client,
    private db: PostgresAdapter,
    private port: number = 3000,
    private readonly hasLeaderLease: () => boolean = () => false,
    private readonly hasCompletedStartup: () => boolean = () => true,
    private readonly discordNotificationsEnabled = true,
    private readonly alertGuildId?: string,
    private readonly shutdownSignal?: AbortSignal,
    private readonly journalDirectory?: string
  ) {
    // Support both HEALTHCHECKS_URL and HEALTH_CHECK_SECRET for healthcheck.io URL
    this.healthchecksUrl = process.env.HEALTHCHECKS_URL || process.env.HEALTH_CHECK_SECRET || null;
    this.adminDb = new AdminAdapter(db.pool);
  }

  async start(): Promise<void> {
    // Try to start server, with fallback ports if primary is in use
    const loopback = Object.values(networkInterfaces())
      .flat()
      .find(entry => entry?.internal && entry.family === 'IPv4');
    if (!loopback) throw new Error('Health server requires a loopback interface');
    const ports = [this.port, this.port + 1, this.port + 2, 0]; // 0 = random available port

    for (const port of ports) {
      try {
        this.server = Bun.serve({
          port,
          hostname: loopback.address,
          fetch: async req => {
            const url = new URL(req.url);

            if (url.pathname === '/live') return new Response(null, { status: 204 });
            if (url.pathname === '/health') {
              if (req.method !== 'GET' && req.method !== 'HEAD')
                return new Response(null, { status: 405 });
              if (!this.httpHealth || Date.now() >= this.httpHealth.until) {
                this.httpHealth = {
                  until: Infinity,
                  pending: this.getHealthStatus().finally(() => {
                    if (this.httpHealth) this.httpHealth.until = Date.now() + 1000;
                  })
                };
              }
              const health = await this.httpHealth.pending;
              const held = this.hasLeaderLease();
              const ready = this.hasCompletedStartup() && this.client.isReady();
              const healthy = ready && held && health.status === 'healthy';
              return Response.json(
                {
                  ...health,
                  status: healthy ? 'healthy' : 'unhealthy',
                  discord: { ...health.discord, ready },
                  leader: { held }
                },
                { status: healthy ? 200 : 503 }
              );
            }

            return new Response('Not Found', { status: 404 });
          }
        });

        this.port = this.server.port ?? port;
        logger.info(`Health server started on port ${this.port}`);
        break;
      } catch (error) {
        if (port === 0) {
          logger.error('Failed to start health server on any port:', error);
          return; // Don't crash the bot, just skip health server
        }
        logger.warn(`Port ${port} in use, trying next...`);
      }
    }

    // Start healthchecks.io pinging if configured
    if (this.healthchecksUrl) {
      this.startHealthchecksPing();
    }

    // Start Discord channel health notifications
    if (this.discordNotificationsEnabled) this.startDiscordHealthNotifications();

    this.recordRuntimeResources();
    this.resourceSampleInterval = setInterval(
      () => this.recordRuntimeResources(),
      this.resourceSampleIntervalMs
    );

    // Note: Graceful shutdown (SIGTERM/SIGINT) is handled in index.ts
    // which calls healthServer.stop() for proper cleanup
  }

  async stop(): Promise<void> {
    if (this.resourceSampleInterval) {
      clearInterval(this.resourceSampleInterval);
      this.resourceSampleInterval = null;
    }
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }

    if (this.discordNotifyInterval) {
      clearInterval(this.discordNotifyInterval);
      this.discordNotifyInterval = null;
    }

    if (this.server) {
      this.server.stop();
      this.server = null;
      logger.info('Health server stopped');
    }
  }

  async notifyShutdown(signal: AbortSignal): Promise<void> {
    if (this.discordNotificationsEnabled) await this.notifyDiscordChannels('shutdown', signal);
  }

  private recordRuntimeResources(): void {
    const memory = process.memoryUsage();
    const sample = {
      bunVersion: Bun.version,
      uptimeSeconds: Math.floor(process.uptime()),
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      externalBytes: memory.external,
      poolTotal: this.db.pool.totalCount,
      poolIdle: this.db.pool.idleCount,
      poolWaiting: this.db.pool.waitingCount
    };
    logger.info('Runtime resource sample', sample);
    void withLangfuseRootTrace(
      {
        name: 'runtime.resource.sample',
        traceName: 'runtime.resource.sample',
        metadata: sample,
        tags: ['runtime']
      },
      async () => undefined
    ).catch(error => logger.debug('Runtime resource trace failed', error));
  }

  private async getHealthStatus(signal = this.shutdownSignal): Promise<HealthStatus> {
    const uptime = Date.now() - this.startTime;

    // Check database
    let dbConnected = false;
    let dbResponseTime: number | undefined;
    try {
      const start = Date.now();
      dbConnected = await this.db.healthCheck(signal);
      dbResponseTime = Date.now() - start;
    } catch (error) {
      logger.error('Database health check failed:', error);
    }

    const discordReady = this.client.isReady() && this.hasCompletedStartup();
    const ping = discordReady ? this.client.ws.ping : -1;
    const guilds = discordReady ? this.client.guilds.cache.size : 0;
    const leaderHeld = this.hasLeaderLease();
    const isHealthy = discordReady && dbConnected && leaderHeld;

    return {
      status: isHealthy ? 'healthy' : 'unhealthy',
      timestamp: new Date().toISOString(),
      uptime: Math.floor(uptime / 1000),
      discord: {
        ready: discordReady,
        ping,
        guilds
      },
      database: {
        connected: dbConnected,
        responseTime: dbResponseTime
      },
      leader: { held: leaderHeld }
    };
  }

  private startHealthchecksPing(): void {
    if (!this.healthchecksUrl) return;

    // Ping every 60 seconds (healthchecks.io best practice)
    this.pingInterval = setInterval(async () => {
      try {
        await this.runHealthchecksPing();
      } catch (error) {
        logger.error('Failed to ping healthchecks.io:', error);
      }
    }, this.healthchecksPingIntervalMs); // 60 seconds

    logger.info('Healthchecks.io integration enabled');
  }

  private buildHealthchecksUrl(mode: 'success' | 'fail' = 'success'): string | null {
    if (!this.healthchecksUrl) {
      return null;
    }

    const baseUrl = this.healthchecksUrl.replace(/\/+$/, '');
    return mode === 'fail' ? `${baseUrl}/fail` : baseUrl;
  }

  private shouldSuppressFailurePing(now: number): { suppress: boolean; reason?: string } {
    if (!this.hasObservedHealthyCheck && now - this.startTime < this.healthchecksStartupGraceMs) {
      return {
        suppress: true,
        reason: 'startup_grace'
      };
    }

    if (this.consecutiveUnhealthyChecks < this.healthchecksFailureThreshold) {
      return {
        suppress: true,
        reason: 'failure_threshold'
      };
    }

    if (this.lastHealthchecksStatus === 'unhealthy') {
      return {
        suppress: true,
        reason: 'already_reported_unhealthy'
      };
    }

    return { suppress: false };
  }

  private async pingHealthchecks(mode: 'success' | 'fail'): Promise<void> {
    const url = this.buildHealthchecksUrl(mode);
    if (!url) {
      return;
    }

    const controller = new globalThis.AbortController();
    const timeout = setTimeout(() => controller.abort(), this.healthchecksRequestTimeoutMs);

    try {
      const response = await fetch(url, {
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`Healthchecks.io ping failed with status ${response.status}`);
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  private async runHealthchecksPing(): Promise<void> {
    const health = await this.getHealthStatus();

    if (health.status === 'healthy') {
      const recoveredFromUnhealthy = this.lastHealthchecksStatus === 'unhealthy';

      this.hasObservedHealthyCheck = true;
      this.consecutiveUnhealthyChecks = 0;
      this.lastHealthchecksStatus = 'healthy';

      await this.pingHealthchecks('success');

      if (recoveredFromUnhealthy) {
        logger.info('Healthchecks.io recovery ping sent');
      } else {
        logger.debug('Healthchecks.io ping sent successfully');
      }
      return;
    }

    this.consecutiveUnhealthyChecks += 1;

    const suppression = this.shouldSuppressFailurePing(Date.now());
    if (suppression.suppress) {
      logger.debug('Suppressing healthchecks.io failure ping', {
        reason: suppression.reason,
        consecutiveUnhealthyChecks: this.consecutiveUnhealthyChecks,
        lastHealthchecksStatus: this.lastHealthchecksStatus,
        uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000)
      });
      return;
    }

    await this.pingHealthchecks('fail');
    this.lastHealthchecksStatus = 'unhealthy';
    logger.warn('Healthchecks.io failure ping sent');
  }

  /**
   * Start periodic health notifications to Discord channels
   * Only sends notifications when health status changes
   */
  private startDiscordHealthNotifications(): void {
    // Check health every 5 minutes. Notify Discord only for sustained outages
    // and recovery after an outage alert has been sent.
    this.discordNotifyInterval = setInterval(async () => {
      try {
        await this.runDiscordHealthNotificationCheck();
      } catch (error) {
        logger.error('Failed to check health for Discord notifications:', error);
      }
    }, 300000); // 5 minutes

    logger.info('Discord health notifications enabled');
  }

  private shouldSuppressDiscordOutageAlert(now: number): { suppress: boolean; reason?: string } {
    if (now - this.startTime < this.healthchecksStartupGraceMs) {
      return {
        suppress: true,
        reason: 'startup_grace'
      };
    }

    if (this.discordConsecutiveUnhealthyChecks < this.healthchecksFailureThreshold) {
      return {
        suppress: true,
        reason: 'failure_threshold'
      };
    }

    if (this.discordOutageAlerted) {
      return {
        suppress: true,
        reason: 'already_reported_unhealthy'
      };
    }

    return { suppress: false };
  }

  // The gateway can resume without emitting another ClientReady event.
  async watchDiscordRecovery(): Promise<void> {
    if (!this.discordNotificationsEnabled) return;
    const check = () =>
      this.runDiscordHealthNotificationCheck().catch(error => {
        logger.error('Failed to check Discord recovery:', error);
      });
    this.client.on(Events.ShardReconnecting, () => {
      this.reconnect = 'offline';
    });
    const resume = () => {
      if (this.reconnect !== 'offline') return;
      this.reconnect = 'resumed';
      void check();
    };
    this.client.on(Events.ShardResume, resume);
    this.client.on(Events.ShardReady, resume);
    await check();
  }

  // Separate from quota records. Store only destinations with an acknowledged down notice.
  private journalRecovery(guildId?: string, channelId?: string, acknowledgedNonce?: string): void {
    // A newer shutdown can finish while Discord is acknowledging an earlier recovery.
    if (
      guildId &&
      acknowledgedNonce &&
      this.pendingRecovery.get(guildId)?.nonce !== acknowledgedNonce
    )
      return;
    const notice = channelId && recovery(channelId);
    if (guildId) {
      if (notice) this.pendingRecovery.set(guildId, notice);
      else this.pendingRecovery.delete(guildId);
    }
    const app = this.client.user?.id;
    if (!app) return;
    const scope = JSON.stringify([process.env.APP_ENV, this.alertGuildId]);
    try {
      const db = openLocalQuotaJournal(
        localJournalPath(app, scope, 'health-', this.journalDirectory)
      );
      try {
        db.exec(
          'CREATE TABLE IF NOT EXISTS pending (guild TEXT PRIMARY KEY, channel TEXT NOT NULL, nonce TEXT)'
        );
        if (!db.query("SELECT 1 FROM pragma_table_info('pending') WHERE name='nonce'").get())
          db.exec('ALTER TABLE pending ADD COLUMN nonce TEXT');
        if (!guildId) {
          db.exec('UPDATE pending SET nonce = lower(hex(randomblob(12))) WHERE nonce IS NULL');
          const rows = db
            .query<{ guild: string; channel: string; nonce: string }, []>(
              'SELECT guild,channel,nonce FROM pending'
            )
            .all();
          for (const row of rows) this.pendingRecovery.set(row.guild, row);
          this.restored = true;
        } else if (notice)
          db.run('INSERT OR REPLACE INTO pending (guild,channel,nonce) VALUES (?,?,?)', [
            guildId,
            notice.channel,
            notice.nonce
          ]);
        else if (acknowledgedNonce)
          db.run('DELETE FROM pending WHERE guild = ? AND nonce = ?', [guildId, acknowledgedNonce]);
        else db.run('DELETE FROM pending WHERE guild = ?', [guildId]);
      } finally {
        db.close();
      }
    } catch (error) {
      logger.error('Discord health journal unavailable:', error);
    }
  }

  private async runDiscordHealthNotificationCheck(): Promise<void> {
    if (this.checkingDiscord) return;
    this.checkingDiscord = true;
    try {
      await this.checkDiscordHealth();
    } finally {
      this.checkingDiscord = false;
    }
  }

  private async checkDiscordHealth(): Promise<void> {
    const signal = this.shutdownSignal;
    if (signal?.aborted) return;
    const health = await this.getHealthStatus();
    if (signal?.aborted) return;

    if (health.status === 'healthy') {
      this.discordConsecutiveUnhealthyChecks = 0;

      if (this.reconnect === 'offline') return;
      if (!this.restored) this.journalRecovery();
      if (this.discordOutageAlerted || this.reconnect === 'resumed' || this.pendingRecovery.size) {
        await this.notifyDiscordChannels('healthy', signal);
        this.discordOutageAlerted = false;
      }

      return;
    }

    this.discordConsecutiveUnhealthyChecks += 1;

    const suppression = this.shouldSuppressDiscordOutageAlert(Date.now());
    if (suppression.suppress) {
      logger.debug('Suppressing Discord health outage notification', {
        reason: suppression.reason,
        consecutiveUnhealthyChecks: this.discordConsecutiveUnhealthyChecks,
        uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000)
      });
      return;
    }

    await this.notifyDiscordChannels('unhealthy', signal);
    this.discordOutageAlerted = true;
  }

  /**
   * Send health status to all configured alert channels
   */
  private async notifyDiscordChannels(
    status: 'healthy' | 'unhealthy' | 'shutdown',
    signal?: AbortSignal
  ): Promise<void> {
    const adminDb = this.adminDb;
    if (signal?.aborted || !this.client.isReady() || !adminDb) return;
    const guilds = [...this.client.guilds.cache].filter(
      ([guildId]) => !this.alertGuildId || guildId === this.alertGuildId
    );
    if (status === 'healthy' && this.reconnect === 'resumed') {
      // Reserve each lookup before awaiting Discord or the database. Null means unresolved.
      for (const [id] of guilds) {
        if (!this.pendingRecovery.has(id)) this.pendingRecovery.set(id, null);
      }
      this.reconnect = null;
    }
    let downHealth: Promise<HealthStatus> | undefined;
    let next = 0;
    const notify = async () => {
      while (!signal?.aborted && next < guilds.length) {
        const [guildId, guild] = guilds[next++]!;
        try {
          let pending = this.pendingRecovery.get(guildId);
          if (status === 'healthy' && pending === undefined) continue;
          const alertChannelId = await adminDb.getAlertsChannel(guildId);
          if (signal?.aborted) return;
          if (pending && pending.channel !== alertChannelId) {
            this.journalRecovery(guildId);
            if (status === 'healthy') continue;
          }
          if (!alertChannelId) {
            this.pendingRecovery.delete(guildId);
            continue;
          }
          if (pending === null) {
            pending = recovery(alertChannelId);
            this.pendingRecovery.set(guildId, pending);
          }
          const channel = await guild.channels.fetch(alertChannelId);
          if (signal?.aborted) return;
          if (!channel || !(channel instanceof TextChannel)) continue;

          // Recovery must still be healthy after earlier Discord sends finish.
          const current =
            status === 'healthy'
              ? await this.getHealthStatus(signal)
              : await (downHealth ??= this.getHealthStatus(signal));
          if (signal?.aborted) return;
          if (
            status === 'healthy' &&
            (current.status !== 'healthy' ||
              !this.hasLeaderLease() ||
              !this.hasCompletedStartup() ||
              !this.client.isReady() ||
              this.reconnect === 'offline')
          )
            return;
          const embed = this.createHealthEmbed(status, current);

          await channel.send({
            embeds: [embed],
            ...(status === 'healthy' && pending && { nonce: pending.nonce, enforceNonce: true })
          });
          if (status === 'healthy') this.journalRecovery(guildId, undefined, pending?.nonce);
          else this.journalRecovery(guildId, alertChannelId);
          logger.debug(`Sent health notification to ${guild.name}`);
        } catch (error) {
          logger.error(`Failed to send health notification to guild ${guildId}:`, error);
        }
      }
    };
    const workers = Math.min(guilds.length, status === 'shutdown' ? 4 : 1);
    await Promise.all(Array.from({ length: workers }, notify));
  }

  /**
   * Create a Discord embed for health status
   */
  private createHealthEmbed(status: 'healthy' | 'unhealthy' | 'shutdown', health: HealthStatus) {
    const statusEmoji = status === 'healthy' ? '✅' : status === 'unhealthy' ? '⚠️' : '🔴';
    const statusColor =
      status === 'healthy' ? 0x00ff00 : status === 'unhealthy' ? 0xffaa00 : 0xff0000;
    const statusText =
      status === 'shutdown' ? 'Shutting Down' : status === 'healthy' ? 'Back online' : 'Unhealthy';

    return {
      title: `${statusEmoji} Bot Health Status: ${statusText}`,
      color: statusColor,
      fields: [
        {
          name: '🤖 Discord',
          value: `Ready: ${health.discord.ready ? 'Yes' : 'No'}\nPing: ${health.discord.ping}ms\nGuilds: ${health.discord.guilds}`,
          inline: true
        },
        {
          name: '🗄️ Database',
          value: `Connected: ${health.database.connected ? 'Yes' : 'No'}${health.database.responseTime ? `\nResponse: ${health.database.responseTime}ms` : ''}`,
          inline: true
        },
        {
          name: '⏱️ Uptime',
          value: `${Math.floor(health.uptime / 3600)}h ${Math.floor((health.uptime % 3600) / 60)}m`,
          inline: true
        }
      ],
      timestamp: new Date().toISOString(),
      footer: {
        text: 'Silo Health Monitor'
      }
    };
  }
}
