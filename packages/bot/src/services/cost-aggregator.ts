import { Pool } from 'pg';
import { logger } from '@silo/core';
import { AdminAdapter, CostSummaryPoolUnavailable } from '../database/admin-adapter';
import { withLangfuseRootTrace, withLangfuseSpan } from '../telemetry/langfuse-client';
import { buildLangfuseTags, buildLangfuseTraceMetadata } from '../telemetry/langfuse-metadata';

// A blocked or rejected row shares locks and individual fallback with this group only.
const GUILD_BATCH_SIZE = 25;

// Periodically aggregates 30-day costs per guild into guild_cost_summary
export class CostAggregator {
  private interval: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private admin: AdminAdapter;
  private pool: Pool;

  constructor(adminDb: AdminAdapter) {
    this.admin = adminDb;
    // AdminAdapter already owns a pool; tap into it
    // @ts-expect-error accessing private property intentionally for reuse
    this.pool = adminDb.pool;
  }

  private buildTraceContext(commandName: string): {
    metadata: Record<string, unknown>;
    tags: string[];
  } {
    const metadataInput = {
      messageType: 'scheduled-job' as const,
      commandName
    };

    return {
      metadata: buildLangfuseTraceMetadata(metadataInput),
      tags: buildLangfuseTags(metadataInput)
    };
  }

  start(intervalMs = 60 * 60 * 1000): void {
    if (this.interval) return;
    this.interval = setInterval(() => void this.run('interval'), intervalMs);
    void this.run('startup');
    logger.info(`CostAggregator started (interval ${intervalMs / 1000}s)`);
  }

  private async run(trigger: 'startup' | 'interval'): Promise<void> {
    // Never let a delayed older snapshot overwrite a later tick's totals.
    if (this.running) return;
    this.running = true;
    try {
      await this.aggregateAll(trigger);
    } catch (error) {
      logger.error('Cost aggregation failed:', error);
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  private async refresh(guilds: string[], trigger: 'startup' | 'interval'): Promise<boolean> {
    const single = guilds.length === 1;
    const context = this.buildTraceContext(single ? 'cost-aggregation-guild' : 'cost-aggregation');
    let written = false;
    try {
      await withLangfuseSpan(
        {
          name: single
            ? 'cost-aggregation.upsert-guild-summary'
            : 'cost-aggregation.upsert-guild-summaries',
          metadata: { ...context.metadata, trigger, guildCount: guilds.length },
          tags: context.tags
        },
        async span => {
          try {
            await this.admin.refreshGuildCostSummaries(guilds);
          } catch (error) {
            // No row can make progress without a connection. Leave the
            // remaining summaries untouched until the next scheduled run.
            if (error instanceof CostSummaryPoolUnavailable) throw error;
            // PostgreSQL errors can contain a complete rejected summary. Keep
            // those details out of logs and automatic span exception recording.
            span?.update({
              level: 'ERROR',
              output: { status: 'failed', retryIndividually: !single }
            });
            return;
          }
          written = true;
          span?.update({ output: { status: 'completed' } });
        }
      );
    } catch (error) {
      if (error instanceof CostSummaryPoolUnavailable) throw error;
      // A failed trace export must not replay a successful write or stop later batches.
      logger.warn('Cost summary tracing failed', { guildCount: guilds.length, written });
    }
    return written;
  }

  private async aggregateAll(trigger: 'startup' | 'interval'): Promise<void> {
    const traceContext = this.buildTraceContext('cost-aggregation');

    await withLangfuseRootTrace(
      {
        name: 'system.cost-aggregation',
        traceName: 'system.cost-aggregation',
        sessionId: 'system:cost-aggregation',
        metadata: {
          ...traceContext.metadata,
          trigger
        },
        tags: traceContext.tags
      },
      async observation => {
        try {
          const guilds = await withLangfuseSpan(
            {
              name: 'cost-aggregation.fetch-active-guilds',
              metadata: {
                ...traceContext.metadata,
                trigger
              },
              tags: traceContext.tags
            },
            async () => this.getActiveGuilds()
          );

          let failedGuildCount = 0;
          let retriedGuildCount = 0;
          for (let offset = 0; offset < guilds.length; offset += GUILD_BATCH_SIZE) {
            const batch = guilds.slice(offset, offset + GUILD_BATCH_SIZE);
            if (batch.length > 1) {
              if (await this.refresh(batch, trigger)) continue;
              // A single bad row can roll back all its neighbors.
              retriedGuildCount += batch.length;
            }
            for (const guildId of batch) {
              if (!(await this.refresh([guildId], trigger))) failedGuildCount++;
            }
          }

          const output = {
            status: failedGuildCount ? 'incomplete' : 'completed',
            trigger,
            guildCount: guilds.length,
            succeededGuilds: guilds.length - failedGuildCount,
            failedGuildCount,
            retriedGuildCount
          };
          if (failedGuildCount || retriedGuildCount) {
            logger.warn('Cost aggregation encountered failures', output);
          }
          observation?.update({ level: failedGuildCount ? 'ERROR' : 'DEFAULT', output });
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          observation?.update({
            level: 'ERROR',
            statusMessage: errorMessage,
            output: {
              status: 'failed',
              trigger,
              error: errorMessage
            }
          });
          throw error;
        }
      }
    );
  }

  private async getActiveGuilds(): Promise<string[]> {
    const res = await this.pool.query(
      // Concurrent schedulers should acquire summary locks in the same order.
      `SELECT DISTINCT guild_id FROM analytics_events WHERE created_at >= NOW() - INTERVAL '30 days' ORDER BY guild_id`
    );
    return res.rows.map(r => r.guild_id as string);
  }
}
