import {
  isManagedGuildCustomPromptDisabled,
  resolveManagedGuildPersonaPolicy
} from '../security/guild-persona-policy';
import { Pool } from 'pg';
import { redactUrlForTelemetry, redactUrlSecurityMetadata } from '../security/url-telemetry';
import { createHash } from 'crypto';
import { performance } from 'node:perf_hooks';
import {
  ServerConfig,
  AuditLog,
  ModAction,
  AnalyticsEvent,
  UserRole,
  ResponseFeedback,
  defaultModels,
  reportedModelIds,
  logger
} from '@silo/core';
import { hashPrompt } from '../security/prompt-policy';

const QUOTA_LOCAL_DATE_SQL = `quota_local_date()`;
const QUOTA_QUERY_TIMEOUT_MS = 5_000;
const PERMISSIONS_QUERY_TIMEOUT_MS = 5_000;

export interface PatchNotesWebhook {
  guildId: string;
  channelId: string;
  webhookId: string;
  encryptedToken: string;
  createdBy: string;
}

function mapPatchNotesWebhook(row: Record<string, string>): PatchNotesWebhook {
  return {
    guildId: row.guild_id!,
    channelId: row.channel_id!,
    webhookId: row.webhook_id!,
    encryptedToken: row.encrypted_token!,
    createdBy: row.created_by!
  };
}

export type QuotaUsageResource =
  'text_tokens' | 'images' | 'voice_minutes' | 'vision_tokens' | 'video_tokens';
export type QuotaReservationStatus = 'reserved' | 'attempted' | 'committed' | 'released';

export interface QuotaReservationRow {
  idempotencyKey: string;
  status: QuotaReservationStatus;
  allowed: boolean;
  reason: string | null;
  requestedAmount: number;
  reservedAmount: number;
  remaining: number;
  userLimit: number;
  guildLimit: number;
  usageDate: string;
  quotaExempt: boolean;
}

export interface QuotaReconciliationCursor {
  expiry: string;
  key: string;
}

export interface QuotaReservationLifecycleRow {
  idempotencyKey: string;
  status: QuotaReservationStatus;
  reservedAmount: number;
  actualAmount: number | null;
  usageDate: string;
  idempotent: boolean;
}

function asFiniteQuotaNumber(value: unknown, fallback = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionalTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizeQuotaDate(value: unknown): string {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
  }
  return typeof value === 'string' ? value.slice(0, 10) : '';
}

function mapQuotaReservationRow(row: Record<string, unknown>): QuotaReservationRow {
  return {
    idempotencyKey: String(row.idempotency_key ?? ''),
    status: String(row.status ?? 'released') as QuotaReservationStatus,
    allowed: row.allowed === true,
    reason: typeof row.reason === 'string' ? row.reason : null,
    requestedAmount: asFiniteQuotaNumber(row.requested_amount),
    reservedAmount: asFiniteQuotaNumber(row.reserved_amount),
    remaining: asFiniteQuotaNumber(row.remaining),
    userLimit: asFiniteQuotaNumber(row.user_limit),
    guildLimit: asFiniteQuotaNumber(row.guild_limit),
    usageDate: normalizeQuotaDate(row.usage_date),
    quotaExempt: row.quota_exempt === true
  };
}

function mapQuotaLifecycleRow(row: Record<string, unknown>): QuotaReservationLifecycleRow {
  return {
    idempotencyKey: String(row.idempotency_key ?? ''),
    status: String(row.status ?? 'released') as QuotaReservationStatus,
    reservedAmount: asFiniteQuotaNumber(row.reserved_amount),
    actualAmount:
      row.actual_amount === null || row.actual_amount === undefined
        ? null
        : asFiniteQuotaNumber(row.actual_amount),
    usageDate: normalizeQuotaDate(row.usage_date),
    idempotent: row.idempotent === true
  };
}

function hashUrl(normalizedUrl: string): string {
  return createHash('sha256').update(normalizedUrl).digest('hex');
}

function isUndefinedColumnError(error: unknown): error is { code: string; message?: string } {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === '42703'
  );
}

export class CostSummaryPoolUnavailable extends Error {
  constructor() {
    super('Cost summary refresh could not acquire a database connection after two attempts');
  }
}

export class AdminAdapter {
  constructor(private pool: Pool) {}

  async getPatchNotesWebhook(guildId: string): Promise<PatchNotesWebhook | null> {
    const result = await this.pool.query(
      `SELECT guild_id, channel_id, webhook_id, encrypted_token, created_by
       FROM guild_patch_note_webhooks WHERE guild_id = $1`,
      [guildId]
    );
    return result.rows[0] ? mapPatchNotesWebhook(result.rows[0]) : null;
  }

  async configurePatchNotesWebhook(
    guildId: string,
    create: () => Promise<PatchNotesWebhook>
  ): Promise<PatchNotesWebhook> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const lock = await client.query(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 83427)) AS acquired',
        [guildId]
      );
      if (!lock.rows[0]?.acquired) throw new Error('Patch-note setup is already running.');
      const existing = await client.query(
        `SELECT guild_id, channel_id, webhook_id, encrypted_token, created_by
         FROM guild_patch_note_webhooks WHERE guild_id = $1`,
        [guildId]
      );
      const webhook = existing.rows[0] ? mapPatchNotesWebhook(existing.rows[0]) : await create();
      if (webhook.guildId !== guildId) throw new Error('Webhook guild mismatch.');
      if (!existing.rows[0]) {
        await client.query(
          `INSERT INTO guild_patch_note_webhooks
           (guild_id, channel_id, webhook_id, encrypted_token, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [guildId, webhook.channelId, webhook.webhookId, webhook.encryptedToken, webhook.createdBy]
        );
      }
      await client.query('COMMIT');
      return webhook;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async claimPatchNotesDelivery(
    guildId: string,
    version: string,
    notesSha256: string,
    userId: string
  ): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO guild_patch_note_deliveries (guild_id, version, notes_sha256, created_by)
       VALUES ($1, $2, $3, $4) ON CONFLICT (guild_id, version) DO NOTHING RETURNING version`,
      [guildId, version, notesSha256, userId]
    );
    return result.rows.length === 1;
  }

  async completePatchNotesDelivery(
    guildId: string,
    version: string,
    messageId: string
  ): Promise<void> {
    const result = await this.pool.query(
      `UPDATE guild_patch_note_deliveries SET status = 'delivered', message_id = $3
       WHERE guild_id = $1 AND version = $2 AND status = 'attempted' RETURNING version`,
      [guildId, version, messageId]
    );
    if (result.rows.length !== 1) throw new Error('Patch-note receipt could not be recorded.');
  }

  private async getStoredSystemPromptState(guildId: string): Promise<{
    systemPrompt: string | null;
    voiceSystemPrompt: string | null;
    enabled: boolean;
  }> {
    const result = await this.pool.query(
      `SELECT system_prompt, voice_system_prompt, system_prompt_enabled 
       FROM server_config WHERE guild_id = $1`,
      [guildId]
    );

    if (result.rows.length === 0) {
      return {
        systemPrompt: null,
        voiceSystemPrompt: null,
        enabled: true
      };
    }

    const row = result.rows[0];
    return {
      systemPrompt: row.system_prompt ?? null,
      voiceSystemPrompt: row.voice_system_prompt ?? null,
      enabled: row.system_prompt_enabled ?? true
    };
  }

  private getEffectiveSystemPromptValue(
    promptState: {
      systemPrompt: string | null;
      voiceSystemPrompt: string | null;
    },
    forVoice: boolean
  ): string | null {
    if (forVoice && promptState.voiceSystemPrompt) {
      return promptState.voiceSystemPrompt;
    }

    return promptState.systemPrompt;
  }

  private mapServerConfigRow(row: any): ServerConfig {
    return {
      guildId: row.guild_id,
      defaultProvider: row.default_provider,
      autoThread: row.auto_thread,
      memoryRetentionDays: row.memory_retention_days,
      rateLimitMultiplier: row.rate_limit_multiplier,
      featuresEnabled: row.features_enabled,
      channelConfigs: row.channel_configs,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    };
  }

  // Server Configuration
  async getServerConfig(guildId: string): Promise<ServerConfig | null> {
    const query = {
      text: 'SELECT * FROM server_config WHERE guild_id = $1',
      values: [guildId],
      query_timeout: PERMISSIONS_QUERY_TIMEOUT_MS
    };
    const result = await this.pool.query(query);

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return this.mapServerConfigRow(row);
  }

  async getConfigView(guildId: string) {
    const query = {
      text: `SELECT auto_thread, memory_retention_days, rate_limit_multiplier,
                    system_prompt, voice_system_prompt, system_prompt_enabled
             FROM server_config WHERE guild_id = $1`,
      values: [guildId],
      query_timeout: PERMISSIONS_QUERY_TIMEOUT_MS
    };
    const { rows } = await this.pool.query<{
      auto_thread: boolean | null;
      memory_retention_days: number | null;
      rate_limit_multiplier: string | null;
      system_prompt: string | null;
      voice_system_prompt: string | null;
      system_prompt_enabled: boolean | null;
    }>(query);
    const row = rows[0];
    return {
      autoThread: row?.auto_thread,
      memoryRetentionDays: row?.memory_retention_days,
      rateLimitMultiplier: row?.rate_limit_multiplier,
      // Keep prompt bodies out of serializable settings. Voice overrides never inherit text here.
      savedPrompt(voice: boolean) {
        if (isManagedGuildCustomPromptDisabled(guildId)) return { prompt: null, enabled: false };
        return {
          prompt: (voice ? row?.voice_system_prompt : row?.system_prompt) ?? null,
          enabled: row?.system_prompt_enabled ?? true
        };
      }
    };
  }

  async getServerRuntimeConfig(
    guildId: string,
    forVoice = false
  ): Promise<{
    serverConfig: ServerConfig | null;
    systemPrompt: { prompt: string | null; enabled: boolean };
  }> {
    const result = await this.pool.query('SELECT * FROM server_config WHERE guild_id = $1', [
      guildId
    ]);

    if (result.rows.length === 0) {
      return {
        serverConfig: null,
        systemPrompt: { prompt: null, enabled: true }
      };
    }

    const row = result.rows[0];
    const enabled = row.system_prompt_enabled ?? true;

    return {
      serverConfig: this.mapServerConfigRow(row),
      systemPrompt: {
        prompt: isManagedGuildCustomPromptDisabled(guildId)
          ? null
          : forVoice && row.voice_system_prompt
            ? row.voice_system_prompt
            : (row.system_prompt ?? null),
        enabled: !isManagedGuildCustomPromptDisabled(guildId) && enabled
      }
    };
  }

  async setServerConfig(
    config: Partial<ServerConfig> & { guildId: string }
  ): Promise<ServerConfig> {
    const result = await this.pool.query(
      `INSERT INTO server_config (guild_id, default_provider, auto_thread, memory_retention_days, 
       rate_limit_multiplier, features_enabled, channel_configs)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (guild_id) 
       DO UPDATE SET 
         default_provider = COALESCE($2, server_config.default_provider),
         auto_thread = COALESCE($3, server_config.auto_thread),
         memory_retention_days = COALESCE($4, server_config.memory_retention_days),
         rate_limit_multiplier = COALESCE($5, server_config.rate_limit_multiplier),
         features_enabled = COALESCE($6, server_config.features_enabled),
         channel_configs = COALESCE($7, server_config.channel_configs),
         updated_at = NOW()
       RETURNING *`,
      [
        config.guildId,
        config.defaultProvider,
        config.autoThread,
        config.memoryRetentionDays,
        config.rateLimitMultiplier,
        config.featuresEnabled ? JSON.stringify(config.featuresEnabled) : null,
        config.channelConfigs ? JSON.stringify(config.channelConfigs) : null
      ]
    );

    const row = result.rows[0];
    return this.mapServerConfigRow(row);
  }

  // Alerts Channel (stored in guild_registry.warning_channel_id)
  async getAlertsChannel(guildId: string): Promise<string | null> {
    const result = await this.pool.query(
      'SELECT warning_channel_id FROM guild_registry WHERE guild_id = $1',
      [guildId]
    );
    return result.rows[0]?.warning_channel_id ?? null;
  }

  async setAlertsChannel(guildId: string, channelId: string | null): Promise<void> {
    await this.pool.query(`UPDATE guild_registry SET warning_channel_id = $2 WHERE guild_id = $1`, [
      guildId,
      channelId
    ]);
  }

  // System Prompts
  // The editor must not copy an inherited text prompt into a voice override.
  async getSavedSystemPrompt(guildId: string, forVoice: boolean) {
    if (isManagedGuildCustomPromptDisabled(guildId)) return { prompt: null, enabled: false };
    const state = await this.getStoredSystemPromptState(guildId);
    return {
      prompt: forVoice ? state.voiceSystemPrompt : state.systemPrompt,
      enabled: state.enabled
    };
  }

  /**
   * Get the system prompt for a guild
   * @param guildId - The guild ID
   * @param forVoice - Whether to get the voice-specific prompt (falls back to regular if not set)
   */
  async getSystemPrompt(
    guildId: string,
    forVoice = false
  ): Promise<{ prompt: string | null; enabled: boolean }> {
    if (isManagedGuildCustomPromptDisabled(guildId)) return { prompt: null, enabled: false };
    const promptState = await this.getStoredSystemPromptState(guildId);

    return {
      prompt: this.getEffectiveSystemPromptValue(promptState, forVoice),
      enabled: promptState.enabled
    };
  }

  /**
   * Set the system prompt for a guild
   * @param guildId - The guild ID
   * @param prompt - The system prompt text (null to clear)
   * @param options - Additional options
   */
  async setSystemPrompt(
    guildId: string,
    prompt: string | null,
    options: {
      forVoice?: boolean;
      enabled?: boolean;
      actorUserId?: string;
      signal?: AbortSignal;
    } = {}
  ): Promise<void> {
    if (isManagedGuildCustomPromptDisabled(guildId))
      throw new Error('This guild uses a managed prompt policy');
    const { forVoice = false, enabled, actorUserId } = options;
    const column = forVoice ? 'voice_system_prompt' : 'system_prompt';
    const previousPromptState = await this.getStoredSystemPromptState(guildId);
    const nextEnabled = enabled ?? previousPromptState.enabled;
    const previousStoredPrompt = forVoice
      ? previousPromptState.voiceSystemPrompt
      : previousPromptState.systemPrompt;
    // A managed voice reset restores the guild persona, not the text override.
    const fallback =
      forVoice && !resolveManagedGuildPersonaPolicy(guildId)
        ? previousPromptState.systemPrompt
        : null;
    const previousEffectivePrompt = previousStoredPrompt || fallback;
    const nextEffectivePrompt = prompt || fallback;
    const previousPromptHash = previousStoredPrompt ? hashPrompt(previousStoredPrompt) : null;
    const nextPromptHash = prompt ? hashPrompt(prompt) : null;
    const previousEffectivePromptHash = previousEffectivePrompt
      ? hashPrompt(previousEffectivePrompt)
      : null;
    const nextEffectivePromptHash = nextEffectivePrompt ? hashPrompt(nextEffectivePrompt) : null;

    // Build query dynamically based on what we're updating
    let query: string;
    let params: (string | boolean | null)[];

    if (enabled !== undefined) {
      query = `
        INSERT INTO server_config (guild_id, ${column}, system_prompt_enabled)
        VALUES ($1, $2, $3)
        ON CONFLICT (guild_id) 
        DO UPDATE SET ${column} = $2, system_prompt_enabled = $3, updated_at = NOW()
      `;
      params = [guildId, prompt, enabled];
    } else {
      query = `
        INSERT INTO server_config (guild_id, ${column})
        VALUES ($1, $2)
        ON CONFLICT (guild_id) 
        DO UPDATE SET ${column} = $2, updated_at = NOW()
      `;
      params = [guildId, prompt];
    }

    options.signal?.throwIfAborted();
    await this.pool.query(query, params);

    // Log the change
    await this.logAction({
      guildId,
      userId: actorUserId || 'system',
      action: forVoice ? 'voice_system_prompt_updated' : 'system_prompt_updated',
      details: {
        promptType: forVoice ? 'voice' : 'text',
        previousPromptHash,
        nextPromptHash,
        previousEnabled: previousPromptState.enabled,
        promptLength: prompt?.length ?? 0,
        enabled: nextEnabled,
        clearedPrompt: prompt === null,
        effectivePromptChanged:
          previousEffectivePromptHash !== nextEffectivePromptHash ||
          previousPromptState.enabled !== nextEnabled
      }
    });
  }

  /**
   * Toggle system prompt enabled/disabled
   */
  async toggleSystemPrompt(
    guildId: string,
    enabled: boolean,
    options: { actorUserId?: string; promptType?: 'text' | 'voice' } = {}
  ): Promise<void> {
    if (isManagedGuildCustomPromptDisabled(guildId))
      throw new Error('This guild uses a managed prompt policy');
    const forVoice = options.promptType === 'voice';
    const previousPromptState = await this.getStoredSystemPromptState(guildId);
    const previousStoredPrompt = forVoice
      ? previousPromptState.voiceSystemPrompt
      : previousPromptState.systemPrompt;

    await this.pool.query(
      `INSERT INTO server_config (guild_id, system_prompt_enabled)
       VALUES ($1, $2)
       ON CONFLICT (guild_id)
       DO UPDATE SET system_prompt_enabled = $2, updated_at = NOW()`,
      [guildId, enabled]
    );

    await this.logAction({
      guildId,
      userId: options.actorUserId || 'system',
      action: 'system_prompt_toggled',
      details: {
        promptType: options.promptType || 'text',
        promptHash: previousStoredPrompt ? hashPrompt(previousStoredPrompt) : null,
        previousEnabled: previousPromptState.enabled,
        enabled,
        effectivePromptChanged: previousPromptState.enabled !== enabled
      }
    });
  }

  // Audit Logging
  async logAction(log: Omit<AuditLog, 'id' | 'createdAt'>): Promise<AuditLog> {
    const result = await this.pool.query(
      `INSERT INTO audit_logs (guild_id, user_id, action, target_id, details)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        log.guildId,
        log.userId,
        log.action,
        log.targetId,
        log.details ? JSON.stringify(log.details) : null
      ]
    );

    const row = result.rows[0];
    return {
      id: row.id,
      guildId: row.guild_id,
      userId: row.user_id,
      action: row.action,
      targetId: row.target_id,
      details: row.details,
      createdAt: new Date(row.created_at)
    };
  }

  async logUrlSecurityEvent(event: {
    guildId: string;
    userId: string;
    channelId?: string | null;
    url: string;
    domain: string;
    action: 'allowed' | 'blocked' | 'skipped';
    reason: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const normalizedUrl = redactUrlForTelemetry(event.url);
    const urlHash = hashUrl(normalizedUrl);
    const metadata = redactUrlSecurityMetadata(event.metadata, event.url);

    try {
      await this.pool.query(
        `INSERT INTO url_security_events (guild_id, user_id, channel_id, url, url_hash, domain, action, reason, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          event.guildId,
          event.userId,
          event.channelId ?? null,
          normalizedUrl,
          urlHash,
          event.domain,
          event.action,
          event.reason,
          JSON.stringify(metadata)
        ]
      );
    } catch (error) {
      if (isUndefinedColumnError(error)) {
        try {
          await this.pool.query(
            `INSERT INTO url_security_events (guild_id, user_id, channel_id, url, domain, action, reason, metadata)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              event.guildId,
              event.userId,
              event.channelId ?? null,
              normalizedUrl,
              event.domain,
              event.action,
              event.reason,
              JSON.stringify({ ...metadata, urlHash })
            ]
          );
          return;
        } catch (fallbackError) {
          logger.error('Failed to log URL security event with legacy schema fallback', {
            guildId: event.guildId,
            userId: event.userId,
            action: event.action,
            reason: event.reason,
            error: fallbackError
          });
          return;
        }
      }

      logger.error('Failed to log URL security event', {
        guildId: event.guildId,
        userId: event.userId,
        action: event.action,
        reason: event.reason,
        error
      });
    }
  }

  async getAuditLogs(guildId: string, limit = 50): Promise<AuditLog[]> {
    const result = await this.pool.query(
      'SELECT * FROM audit_logs WHERE guild_id = $1 ORDER BY created_at DESC LIMIT $2',
      [guildId, limit]
    );

    return result.rows.map((row: any) => ({
      id: row.id,
      guildId: row.guild_id,
      userId: row.user_id,
      action: row.action,
      targetId: row.target_id,
      details: row.details,
      createdAt: new Date(row.created_at)
    }));
  }

  // Moderation Actions
  async logModAction(action: Omit<ModAction, 'id' | 'createdAt'>): Promise<ModAction> {
    const result = await this.pool.query(
      `INSERT INTO mod_actions (guild_id, moderator_id, target_user_id, action_type, reason, duration, message_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        action.guildId,
        action.moderatorId,
        action.targetUserId,
        action.actionType,
        action.reason,
        action.duration,
        action.messageCount
      ]
    );

    const row = result.rows[0];
    return {
      id: row.id,
      guildId: row.guild_id,
      moderatorId: row.moderator_id,
      targetUserId: row.target_user_id,
      actionType: row.action_type,
      reason: row.reason,
      duration: row.duration,
      messageCount: row.message_count,
      createdAt: new Date(row.created_at)
    };
  }

  async getModHistory(guildId: string, targetUserId?: string, limit = 50): Promise<ModAction[]> {
    const query = targetUserId
      ? 'SELECT * FROM mod_actions WHERE guild_id = $1 AND target_user_id = $2 ORDER BY created_at DESC LIMIT $3'
      : 'SELECT * FROM mod_actions WHERE guild_id = $1 ORDER BY created_at DESC LIMIT $2';

    const params = targetUserId ? [guildId, targetUserId, limit] : [guildId, limit];
    const result = await this.pool.query(query, params);

    return result.rows.map((row: any) => ({
      id: row.id,
      guildId: row.guild_id,
      moderatorId: row.moderator_id,
      targetUserId: row.target_user_id,
      actionType: row.action_type,
      reason: row.reason,
      duration: row.duration,
      messageCount: row.message_count,
      createdAt: new Date(row.created_at)
    }));
  }

  // Analytics
  async logEvent(event: Omit<AnalyticsEvent, 'id' | 'createdAt'>): Promise<void> {
    try {
      const createdAt = new Date();
      const isSearch = event.command === 'search' || event.command === 'current-status-search';
      const hasSearchPricingInputs =
        !isSearch ||
        (Boolean(event.model?.trim()) &&
          event.inputTokens !== undefined &&
          event.outputTokens !== undefined);
      const hasUsageAnomaly = event.metadata?.usageAnomaly !== undefined;
      const cost =
        event.provider && hasSearchPricingInputs && !hasUsageAnomaly
          ? await this.calculateEventCost({
              provider: event.provider,
              model: event.model,
              occurredAt: createdAt,
              inputTokens: event.inputTokens,
              imageInputTokens: event.imageInputTokens,
              outputTokens: event.outputTokens,
              images:
                event.success && (event.command === 'draw' || event.command === 'image_generation')
                  ? 1
                  : 0,
              voiceMinutes: event.durationMs ? event.durationMs / 60000 : 0
            }).catch(error => {
              logger.warn('Analytics pricing lookup failed', {
                errorType: error instanceof Error ? error.name : 'unknown'
              });
              return null;
            })
          : null;
      const metadata =
        event.imageInputTokens === undefined
          ? event.metadata
          : { ...event.metadata, imageInputTokens: event.imageInputTokens };

      await this.pool.query(
        `INSERT INTO analytics_events (guild_id, user_id, event_type, command, provider, model, input_tokens, output_tokens, tokens_used, response_time_ms, duration_ms, success, metadata, estimated_cost_usd, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          event.guildId,
          event.userId,
          event.eventType,
          event.command,
          event.provider,
          event.model ?? null,
          hasUsageAnomaly ? 0 : (event.inputTokens ?? 0),
          hasUsageAnomaly ? 0 : (event.outputTokens ?? 0),
          hasUsageAnomaly ? 0 : (event.tokensUsed ?? 0),
          event.responseTimeMs ?? null,
          event.durationMs ?? null,
          event.success,
          metadata ? JSON.stringify(metadata) : null,
          cost,
          createdAt
        ]
      );
    } catch (error) {
      logger.error('Failed to log analytics event:', error);
    }
  }

  async getAnalytics(guildId: string, since: Date): Promise<AnalyticsEvent[]> {
    const result = await this.pool.query(
      'SELECT * FROM analytics_events WHERE guild_id = $1 AND created_at >= $2 ORDER BY created_at DESC',
      [guildId, since]
    );

    return result.rows.map((row: any) => ({
      id: row.id,
      guildId: row.guild_id,
      userId: row.user_id,
      eventType: row.event_type,
      command: row.command,
      provider: row.provider,
      model: row.model,
      inputTokens: row.input_tokens,
      imageInputTokens: optionalTokenCount(row.metadata?.imageInputTokens),
      outputTokens: row.output_tokens,
      tokensUsed: row.tokens_used,
      durationMs: row.duration_ms,
      estimatedCostUsd: row.estimated_cost_usd == null ? undefined : Number(row.estimated_cost_usd),
      responseTimeMs: row.response_time_ms,
      success: row.success,
      metadata: row.metadata,
      createdAt: new Date(row.created_at)
    }));
  }

  async getGuildCostAggregate(guildId: string): Promise<{
    inputTokens: number;
    outputTokens: number;
    images: number;
    totalCost: number;
    textCostUsd: number;
    imageCostUsd: number;
    voiceCostUsd: number;
    unknownCostEvents: number;
    totalVoiceMinutes: number;
    providerBreakdown: Record<string, number>;
  }> {
    return (await this.getGuildCostAggregates([guildId]))[0]!;
  }

  private async getGuildCostAggregates(guildIds: string[], db: Pick<Pool, 'query'> = this.pool) {
    // Keep the plain equality plan for /analytics and single-guild refreshes.
    const single = guildIds.length === 1;
    const aggregate = `SELECT
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(images), 0) AS images,
         COALESCE(SUM(provider_cost), 0) AS total_cost,
         COALESCE(SUM(text_cost), 0) AS text_cost,
         COALESCE(SUM(image_cost), 0) AS image_cost,
         COALESCE(SUM(voice_cost), 0) AS voice_cost,
         COALESCE(SUM(unknown_cost_events), 0) AS unknown_cost_events,
         COALESCE(SUM(voice_minutes), 0) AS voice_minutes,
         COALESCE(
           jsonb_object_agg(provider, provider_cost) FILTER (WHERE provider IS NOT NULL),
           '{}'::jsonb
         ) AS provider_breakdown
       FROM (
         SELECT provider,
                COALESCE(SUM(estimated_cost_usd), 0) AS provider_cost,
                COUNT(*) FILTER (WHERE provider IS NOT NULL AND estimated_cost_usd IS NULL) AS unknown_cost_events,
                SUM(COALESCE(input_tokens, 0)) AS input_tokens,
                SUM(COALESCE(output_tokens, 0)) AS output_tokens,
                SUM(CASE WHEN command IN ('draw', 'image_generation') AND success AND provider IS NOT NULL THEN 1 ELSE 0 END) AS images,
                COALESCE(SUM(CASE WHEN command IS NULL OR command NOT IN ('draw', 'image_generation', 'speak') THEN COALESCE(estimated_cost_usd, 0) ELSE 0 END), 0) AS text_cost,
                COALESCE(SUM(CASE WHEN command IN ('draw', 'image_generation') THEN COALESCE(estimated_cost_usd, 0) ELSE 0 END), 0) AS image_cost,
                COALESCE(SUM(CASE WHEN command = 'speak' THEN COALESCE(estimated_cost_usd, 0) ELSE 0 END), 0) AS voice_cost,
                COALESCE(SUM(CASE WHEN command = 'speak' THEN COALESCE(duration_ms, 0) / 60000.0 ELSE 0 END), 0) AS voice_minutes
           FROM analytics_events
          WHERE guild_id = ${single ? '$1' : 'requested.id'}
            AND created_at >= NOW() - INTERVAL '30 days'
          GROUP BY provider
       ) AS per_provider`;
    const result = single
      ? await db.query(aggregate, guildIds)
      : await db.query(
          `SELECT requested.id AS guild_id, summary.*
           FROM unnest($1::text[]) AS requested(id)
           CROSS JOIN LATERAL (${aggregate}) AS summary`,
          [guildIds]
        );

    // Never rely on PostgreSQL row order to associate totals with a guild.
    const byGuild = new Map(result.rows.map(row => [single ? guildIds[0] : row.guild_id, row]));
    // An empty event set still produces one aggregate row. A missing row is a
    // broken result contract and must never clear an existing summary.
    if (result.rows.length !== guildIds.length || byGuild.size !== guildIds.length) {
      throw new Error('Unexpected guild aggregate count');
    }
    return guildIds.map(guildId => {
      const row = byGuild.get(guildId);
      if (!row) throw new Error('Missing guild aggregate');
      return {
        inputTokens: Number(row.input_tokens) || 0,
        outputTokens: Number(row.output_tokens) || 0,
        images: Number(row.images) || 0,
        totalCost: Number(row.total_cost) || 0,
        textCostUsd: Number(row.text_cost) || 0,
        imageCostUsd: Number(row.image_cost) || 0,
        voiceCostUsd: Number(row.voice_cost) || 0,
        unknownCostEvents: Number(row.unknown_cost_events) || 0,
        totalVoiceMinutes: Number(row.voice_minutes) || 0,
        providerBreakdown: row.provider_breakdown || {}
      };
    });
  }

  async upsertGuildCostSummary(guildId: string): Promise<void> {
    await this.upsertGuildCostSummaries([guildId]);
  }

  // The scheduled job owns this transaction. Keep the read and write on one
  // snapshot so a concurrent update aborts the write instead of overwriting newer totals.
  async refreshGuildCostSummaries(guildIds: string[]): Promise<void> {
    // Acquisition fails before any guild-specific work. Retry once for the
    // whole batch without exposing connection details to logs or traces.
    const client = await this.pool
      .connect()
      .catch(() => this.pool.connect())
      .catch(() => {
        throw new CostSummaryPoolUnavailable();
      });
    let discard = false;
    // pg-pool removes its idle error listener during checkout. A disconnect
    // between queries can emit multiple errors before the next query rejects.
    const disconnected = () => {
      discard = true;
    };
    client.on('error', disconnected);
    try {
      // Bound lock waits and release locks if the worker disappears before COMMIT.
      // Respect shorter operator settings. PostgreSQL reports unlimited waits as zero.
      await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ;
        SELECT set_config(name, cap, true)
        FROM (VALUES ('lock_timeout', '500ms'), ('idle_in_transaction_session_timeout', '30s'))
          AS limits(name, cap)
        WHERE current_setting(name)::interval NOT BETWEEN interval '1ms' AND cap::interval`);
      await this.upsertGuildCostSummaries(guildIds, client);
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.removeListener('error', disconnected);
      client.release(discard);
    }
  }

  async upsertGuildCostSummaries(
    guildIds: string[],
    db: Pick<Pool, 'query'> = this.pool
  ): Promise<void> {
    if (!guildIds.length) return;
    const aggregates = await this.getGuildCostAggregates(guildIds, db);
    const periodStart = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const periodEnd = new Date();

    const parameters: unknown[] = [];
    const tuples = aggregates.map((agg, index) => {
      const fields = [
        guildIds[index],
        periodStart,
        periodEnd,
        agg.inputTokens,
        agg.outputTokens,
        agg.images,
        agg.totalVoiceMinutes,
        agg.textCostUsd,
        agg.imageCostUsd,
        agg.voiceCostUsd,
        JSON.stringify(agg.providerBreakdown),
        agg.unknownCostEvents
      ];
      const placeholders = fields.map(field => '$' + parameters.push(field));
      return `(${placeholders.join(', ')}, NOW())`;
    });

    const written = await db.query(
      `INSERT INTO guild_cost_summary (
         guild_id, period_start, period_end, total_input_tokens, total_output_tokens,
         total_images, total_voice_minutes, text_cost_usd, image_cost_usd, voice_cost_usd,
         provider_breakdown, unknown_cost_events, last_updated_at
       ) VALUES ${tuples.join(', ')}
       ON CONFLICT (guild_id)
       DO UPDATE SET
         period_start = EXCLUDED.period_start,
         period_end = EXCLUDED.period_end,
         total_input_tokens = EXCLUDED.total_input_tokens,
         total_output_tokens = EXCLUDED.total_output_tokens,
         total_images = EXCLUDED.total_images,
         total_voice_minutes = EXCLUDED.total_voice_minutes,
         text_cost_usd = EXCLUDED.text_cost_usd,
         image_cost_usd = EXCLUDED.image_cost_usd,
         voice_cost_usd = EXCLUDED.voice_cost_usd,
         provider_breakdown = EXCLUDED.provider_breakdown,
         unknown_cost_events = EXCLUDED.unknown_cost_events,
         last_updated_at = NOW()`,
      parameters
    );
    if (written.rowCount !== guildIds.length) throw new Error('Incomplete guild summary write');
  }

  // --- Cost helpers ---
  async calculateEventCost(params: {
    provider?: string;
    model?: string;
    occurredAt?: Date;
    inputTokens?: number | null;
    imageInputTokens?: number;
    outputTokens?: number | null;
    images?: number;
    voiceMinutes?: number;
  }): Promise<number | null> {
    const { provider, model } = params;
    if (!provider?.trim() || !model?.trim()) return null;
    const isFlare =
      provider === 'openai' &&
      (model === defaultModels.openai.image || model === reportedModelIds.openaiImage);
    const input = params.inputTokens ?? 0;
    const output = params.outputTokens ?? 0;
    const images = params.images ?? 0;
    const voice = params.voiceMinutes ?? 0;
    if (params.inputTokens == null && params.outputTokens == null && images === 0 && voice === 0) {
      return null;
    }

    const pricingDate = (params.occurredAt ?? new Date()).toISOString().slice(0, 10);
    const priceResult = await this.pool.query(
      `SELECT input_cost_per_1k, image_input_cost_per_1k, output_cost_per_1k, image_cost, voice_cost_per_minute
         FROM provider_pricing
        WHERE provider = $1 AND model = $2
          AND effective_from <= $3::date
          AND (effective_to IS NULL OR effective_to >= $3::date)
        ORDER BY effective_from DESC
        LIMIT 2`,
      [provider, model, pricingDate]
    );

    if (priceResult.rows.length !== 1) {
      logger.warn(
        priceResult.rows.length === 0
          ? 'Provider pricing row is missing'
          : 'Provider pricing rows overlap',
        { provider, model }
      );
      return null;
    }

    const price = priceResult.rows[0];
    const imageInput = params.imageInputTokens ?? 0;
    const imageTokenPricing =
      images > 0 && (isFlare || price.image_input_cost_per_1k != null || imageInput > 0);
    if (
      ![input, imageInput, output, images].every(
        value => Number.isSafeInteger(value) && value >= 0
      ) ||
      !Number.isFinite(voice) ||
      voice < 0 ||
      imageInput > input ||
      (imageTokenPricing &&
        (params.inputTokens == null || params.imageInputTokens == null || output === 0))
    ) {
      return null;
    }

    const charges = [
      [(input - imageInput) / 1000, price.input_cost_per_1k, imageTokenPricing],
      [imageInput / 1000, price.image_input_cost_per_1k, imageTokenPricing],
      [output / 1000, price.output_cost_per_1k, imageTokenPricing],
      [imageTokenPricing && price.image_cost == null ? 0 : images, price.image_cost, false],
      [voice, price.voice_cost_per_minute, false]
    ] as const;
    let cost = 0;
    for (const [units, rate, required] of charges) {
      if (!required && units === 0) continue;
      const amount =
        typeof rate === 'number' || (typeof rate === 'string' && rate.trim()) ? Number(rate) : NaN;
      if (!Number.isFinite(amount) || amount < 0) {
        logger.warn('Provider pricing rate is missing or invalid', { provider, model });
        return null;
      }
      cost += units * amount;
    }
    return Number.isFinite(cost) ? Number(cost.toFixed(6)) : null;
  }

  // User Roles
  async getUserRole(guildId: string, userId: string): Promise<UserRole | null> {
    const query = {
      text: 'SELECT * FROM user_roles WHERE guild_id = $1 AND user_id = $2',
      values: [guildId, userId],
      query_timeout: PERMISSIONS_QUERY_TIMEOUT_MS
    };
    const result = await this.pool.query(query);

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return {
      guildId: row.guild_id,
      userId: row.user_id,
      roleTier: row.role_tier,
      grantedBy: row.granted_by,
      grantedAt: new Date(row.granted_at)
    };
  }

  async setUserRole(role: Omit<UserRole, 'grantedAt'>): Promise<UserRole> {
    const result = await this.pool.query(
      `INSERT INTO user_roles (guild_id, user_id, role_tier, granted_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (guild_id, user_id)
       DO UPDATE SET role_tier = $3, granted_by = $4, granted_at = NOW()
       RETURNING *`,
      [role.guildId, role.userId, role.roleTier, role.grantedBy]
    );

    const row = result.rows[0];
    return {
      guildId: row.guild_id,
      userId: row.user_id,
      roleTier: row.role_tier,
      grantedBy: row.granted_by,
      grantedAt: new Date(row.granted_at)
    };
  }

  // Response Feedback
  async logFeedback(feedback: Omit<ResponseFeedback, 'id' | 'createdAt'>): Promise<void> {
    await this.pool.query(
      `INSERT INTO response_feedback (guild_id, channel_id, message_id, user_id, feedback_type, original_provider)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (guild_id, message_id, user_id, feedback_type) DO NOTHING`,
      [
        feedback.guildId,
        feedback.channelId,
        feedback.messageId,
        feedback.userId,
        feedback.feedbackType,
        feedback.originalProvider
      ]
    );
  }

  async getFeedbackStats(guildId: string, since: Date): Promise<Record<string, number>> {
    const result = await this.pool.query(
      `SELECT feedback_type, COUNT(*) as count 
       FROM response_feedback 
       WHERE guild_id = $1 AND created_at >= $2 
       GROUP BY feedback_type`,
      [guildId, since]
    );

    const stats: Record<string, number> = {};
    for (const row of result.rows) {
      stats[row.feedback_type] = parseInt(row.count);
    }
    return stats;
  }

  // User Feedback (from /feedback command)
  async submitFeedback(feedback: {
    interactionId: string;
    guildId: string;
    userId: string;
    username: string;
    feedbackType: 'bug' | 'feature' | 'general' | 'praise';
    content: string;
    context: string | null;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO user_feedback (guild_id, user_id, feedback_type, message, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT ((metadata->>'interactionId')) WHERE metadata ? 'interactionId' DO NOTHING`,
      [
        feedback.guildId,
        feedback.userId,
        feedback.feedbackType,
        feedback.content,
        JSON.stringify({
          username: feedback.username,
          context: feedback.context,
          interactionId: feedback.interactionId
        })
      ]
    );
  }

  // Quota Management
  async getGuildQuota(guildId: string): Promise<{
    textTokensMax: number;
    imagesMax: number;
    voiceMinutesMax: number;
    visionTokensMax: number;
    videoTokensMax: number;
  } | null> {
    const result = await this.pool.query('SELECT * FROM guild_quotas WHERE guild_id = $1', [
      guildId
    ]);

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    // Fixed: use correct column names (daily_* instead of *_max)
    return {
      textTokensMax: row.daily_text_tokens ?? row.text_tokens_max ?? 50000,
      imagesMax: row.daily_images ?? row.images_max ?? 5,
      voiceMinutesMax: row.daily_voice_minutes ?? row.voice_minutes_max ?? 15,
      visionTokensMax: row.daily_vision_tokens ?? 20000,
      videoTokensMax: row.daily_video_tokens ?? 500
    };
  }

  async isGuildExempt(
    guildId: string
  ): Promise<{ quotaExempt: boolean; rateLimitExempt: boolean }> {
    const result = await this.pool.query(
      `SELECT quota_exempt, rate_limit_exempt FROM guild_quotas WHERE guild_id = $1`,
      [guildId]
    );

    if (result.rows.length === 0) {
      return { quotaExempt: false, rateLimitExempt: false };
    }

    const row = result.rows[0];
    return {
      quotaExempt: row.quota_exempt === true,
      rateLimitExempt: row.rate_limit_exempt === true
    };
  }

  async setGuildQuota(
    guildId: string,
    quota: {
      textTokensMax?: number;
      imagesMax?: number;
      voiceMinutesMax?: number;
    }
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO guild_quotas (guild_id, text_tokens_max, images_max, voice_minutes_max)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (guild_id)
       DO UPDATE SET 
         text_tokens_max = COALESCE($2, guild_quotas.text_tokens_max),
         images_max = COALESCE($3, guild_quotas.images_max),
         voice_minutes_max = COALESCE($4, guild_quotas.voice_minutes_max),
         updated_at = NOW()`,
      [guildId, quota.textTokensMax, quota.imagesMax, quota.voiceMinutesMax]
    );
  }

  async checkGuildQuota(
    guildId: string,
    usageType: 'text_tokens' | 'images' | 'voice_minutes' | 'vision_tokens' | 'video_tokens',
    amount: number
  ): Promise<{ allowed: boolean; remaining: number; max: number }> {
    const result = await this.pool.query(
      `SELECT
         COALESCE(
           (
             SELECT CASE $2
               WHEN 'text_tokens' THEN COALESCE(gq.daily_text_tokens, 50000)
               WHEN 'images' THEN COALESCE(gq.daily_images, 5)
               WHEN 'voice_minutes' THEN COALESCE(gq.daily_voice_minutes, 15)
               WHEN 'vision_tokens' THEN COALESCE(gq.daily_vision_tokens, 20000)
               WHEN 'video_tokens' THEN COALESCE(gq.daily_video_tokens, 500)
             END
             FROM guild_quotas gq
             WHERE gq.guild_id = $1
           ),
           CASE $2
             WHEN 'text_tokens' THEN 50000
             WHEN 'images' THEN 5
             WHEN 'voice_minutes' THEN 15
             WHEN 'vision_tokens' THEN 20000
             WHEN 'video_tokens' THEN 500
           END
         ) AS quota_limit,
         COALESCE(
           (
             SELECT CASE $2
               WHEN 'text_tokens' THEN COALESCE(gdu.total_text_tokens, 0)
               WHEN 'images' THEN COALESCE(gdu.total_images, 0)
               WHEN 'voice_minutes' THEN COALESCE(gdu.total_voice_minutes, 0)
               WHEN 'vision_tokens' THEN COALESCE(gdu.total_vision_tokens, 0)
               WHEN 'video_tokens' THEN COALESCE(gdu.total_video_tokens, 0)
             END
             FROM guild_daily_usage gdu
             WHERE gdu.guild_id = $1 AND gdu.usage_date = ${QUOTA_LOCAL_DATE_SQL}
           ),
           0
         ) AS current_usage`,
      [guildId, usageType]
    );

    const quotaLimit = Number(result.rows[0]?.quota_limit || 0);
    const currentUsage = Number(result.rows[0]?.current_usage || 0);
    const remaining = Math.max(0, quotaLimit - currentUsage);
    const allowed = currentUsage + amount <= quotaLimit;

    return {
      allowed,
      remaining,
      max: quotaLimit
    };
  }

  async incrementUsage(
    guildId: string,
    userId: string,
    usageType: 'text_tokens' | 'images' | 'voice_minutes' | 'vision_tokens' | 'video_tokens',
    amount: number
  ): Promise<boolean> {
    if (usageType === 'vision_tokens' || usageType === 'video_tokens') {
      logger.warn('incrementUsage called for tokenized resource without atomic limit; skipping', {
        usageType
      });
      return false;
    }

    const result = await this.pool.query('SELECT increment_usage($1, $2, $3, $4) as success', [
      guildId,
      userId,
      usageType,
      amount
    ]);

    return result.rows[0]?.success ?? false;
  }

  async getGuildDailyUsage(guildId: string): Promise<{
    textTokens: number;
    images: number;
    voiceMinutes: number;
    visionTokens: number;
    videoTokens: number;
    date: Date;
  } | null> {
    const result = await this.pool.query(
      `SELECT * FROM guild_daily_usage 
       WHERE guild_id = $1 AND usage_date = ${QUOTA_LOCAL_DATE_SQL}`,
      [guildId]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return {
      textTokens: row.total_text_tokens || 0,
      images: row.total_images || 0,
      voiceMinutes: row.total_voice_minutes || 0,
      visionTokens: row.total_vision_tokens || 0,
      videoTokens: row.total_video_tokens || 0,
      date: new Date(row.usage_date)
    };
  }

  async getUserDailyUsage(
    guildId: string,
    userId: string
  ): Promise<{
    textTokens: number;
    images: number;
    voiceMinutes: number;
    visionTokens: number;
    videoTokens: number;
  } | null> {
    const result = await this.pool.query(
      `SELECT 
         COALESCE(text_tokens_used, 0) as text_tokens,
         COALESCE(images_used, 0) as images,
         COALESCE(voice_minutes_used, 0) as voice_minutes,
         COALESCE(vision_tokens_used, 0) as vision_tokens,
         COALESCE(video_tokens_used, 0) as video_tokens
       FROM usage_tracking
       WHERE guild_id = $1 AND user_id = $2 AND usage_date = ${QUOTA_LOCAL_DATE_SQL}`,
      [guildId, userId]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return {
      textTokens: parseInt(row.text_tokens) || 0,
      images: parseInt(row.images) || 0,
      voiceMinutes: parseInt(row.voice_minutes) || 0,
      visionTokens: parseInt(row.vision_tokens) || 0,
      videoTokens: parseInt(row.video_tokens) || 0
    };
  }

  async getGuildQuotaLimits(guildId: string): Promise<{
    textTokens: number;
    images: number;
    voiceMinutes: number;
    videoTokens: number;
  }> {
    const result = await this.pool.query(
      `SELECT 
         COALESCE(daily_text_tokens, 50000) as text_tokens,
         COALESCE(daily_images, 5) as images,
         COALESCE(daily_voice_minutes, 15) as voice_minutes,
         COALESCE(daily_video_tokens, 500) as video_tokens
       FROM guild_quotas
       WHERE guild_id = $1`,
      [guildId]
    );

    if (result.rows.length === 0) {
      return {
        textTokens: 50000,
        images: 5,
        voiceMinutes: 15,
        videoTokens: 500
      };
    }

    const row = result.rows[0];
    return {
      textTokens: parseInt(row.text_tokens) || 50000,
      images: parseInt(row.images) || 5,
      voiceMinutes: parseInt(row.voice_minutes) || 15,
      videoTokens: parseInt(row.video_tokens) || 500
    };
  }

  // ============================================================================
  // NEW: Role Tier Quota Methods (database-driven quotas)
  // ============================================================================

  /**
   * Get quota limits for a role tier (guild-specific or global fallback)
   */
  async getRoleTierQuota(
    guildId: string,
    roleTier: 'admin' | 'moderator' | 'trusted' | 'member' | 'restricted'
  ): Promise<{
    textTokens: number;
    images: number;
    voiceMinutes: number;
    visionTokens: number;
    videoTokens: number;
  }> {
    // Use the SQL function for proper fallback logic
    const result = await this.pool.query(`SELECT * FROM get_role_tier_quota($1, $2)`, [
      guildId,
      roleTier
    ]);

    if (result.rows.length === 0) {
      // Fallback to hardcoded defaults if no database entries exist
      const defaults: Record<
        string,
        {
          textTokens: number;
          images: number;
          voiceMinutes: number;
          visionTokens: number;
          videoTokens: number;
        }
      > = {
        admin: {
          textTokens: 50000,
          images: 5,
          voiceMinutes: 15,
          visionTokens: 10000,
          videoTokens: 500
        },
        moderator: {
          textTokens: 20000,
          images: 3,
          voiceMinutes: 10,
          visionTokens: 5000,
          videoTokens: 300
        },
        trusted: {
          textTokens: 13000,
          images: 2,
          voiceMinutes: 5,
          visionTokens: 4000,
          videoTokens: 200
        },
        member: {
          textTokens: 7000,
          images: 1,
          voiceMinutes: 0,
          visionTokens: 1500,
          videoTokens: 100
        },
        restricted: { textTokens: 0, images: 0, voiceMinutes: 0, visionTokens: 0, videoTokens: 0 }
      };
      const defaultMember = {
        textTokens: 7000,
        images: 1,
        voiceMinutes: 0,
        visionTokens: 1500,
        videoTokens: 100
      };
      return defaults[roleTier] ?? defaultMember;
    }

    if (result.rows.length > 1) {
      // Fail-closed for ambiguous quota rows: use the most restrictive values.
      logger.error(
        'Multiple quota rows returned for role tier lookup; applying restrictive merge',
        {
          guildId,
          roleTier,
          rowCount: result.rows.length
        }
      );

      const restrictive = result.rows.reduce(
        (acc, row) => ({
          textTokens: Math.min(acc.textTokens, row.text_tokens ?? 0),
          images: Math.min(acc.images, row.images ?? 0),
          voiceMinutes: Math.min(acc.voiceMinutes, row.voice_minutes ?? 0),
          visionTokens: Math.min(acc.visionTokens, row.vision_tokens ?? 0),
          videoTokens: Math.min(acc.videoTokens, row.video_tokens ?? 0)
        }),
        {
          textTokens: Number.MAX_SAFE_INTEGER,
          images: Number.MAX_SAFE_INTEGER,
          voiceMinutes: Number.MAX_SAFE_INTEGER,
          visionTokens: Number.MAX_SAFE_INTEGER,
          videoTokens: Number.MAX_SAFE_INTEGER
        }
      );

      return restrictive;
    }

    const row = result.rows[0];
    return {
      textTokens: row.text_tokens ?? 0,
      images: row.images ?? 0,
      voiceMinutes: row.voice_minutes ?? 0,
      visionTokens: row.vision_tokens ?? 0,
      videoTokens: row.video_tokens ?? 0
    };
  }

  /**
   * Atomic increment usage with race-condition protection
   * Returns success status, new total, and remaining quota
   */
  async atomicIncrementUsage(
    guildId: string,
    userId: string,
    usageType: 'text_tokens' | 'images' | 'voice_minutes' | 'vision_tokens' | 'video_tokens',
    amount: number,
    userLimit: number
  ): Promise<{ success: boolean; newTotal: number; remaining: number }> {
    const result = await this.pool.query(
      `SELECT * FROM increment_usage_atomic($1, $2, $3, $4, $5)`,
      [guildId, userId, usageType, amount, userLimit]
    );

    if (result.rows.length === 0) {
      return { success: false, newTotal: 0, remaining: 0 };
    }

    const row = result.rows[0];
    return {
      success: row.success ?? false,
      newTotal: row.new_total ?? 0,
      remaining: row.remaining ?? 0
    };
  }

  /**
   * Atomically reserves quota before billable provider work. Limits and the
   * quota date are resolved inside PostgreSQL so concurrent callers share one
   * authoritative decision.
   */
  async reserveQuotaUsage(params: {
    idempotencyKey: string;
    guildId: string;
    userId: string;
    roleTier: 'admin' | 'moderator' | 'trusted' | 'member' | 'restricted';
    resource: QuotaUsageResource;
    requestedAmount: number;
    minimumAmount: number;
    signal?: AbortSignal;
  }): Promise<QuotaReservationRow> {
    params.signal?.throwIfAborted();
    const client = await this.pool.connect();
    const controlTimeout = { query_timeout: QUOTA_QUERY_TIMEOUT_MS };
    let transactionStarted = false;
    let discardClient = false;
    let committing: QuotaReservationRow | undefined;
    let released = false;
    try {
      params.signal?.throwIfAborted();
      // Batch only fixed transaction settings. Discard the client on partial setup.
      await client.query({
        text: `BEGIN;
               SET LOCAL statement_timeout = ${QUOTA_QUERY_TIMEOUT_MS};
               SET LOCAL idle_in_transaction_session_timeout = ${QUOTA_QUERY_TIMEOUT_MS + 1_000}`,
        ...controlTimeout
      });
      transactionStarted = true;
      // The SELECT remains inside a transaction. A missing reply cannot commit it.
      const reserve = {
        text: 'SELECT * FROM public.reserve_quota_usage($1, $2, $3, $4, $5, $6, $7)',
        query_timeout: QUOTA_QUERY_TIMEOUT_MS + 1_000,
        values: [
          params.idempotencyKey,
          params.guildId,
          params.userId,
          params.roleTier,
          params.resource,
          params.requestedAmount,
          params.minimumAmount
        ]
      };
      params.signal?.throwIfAborted();
      const result = await client.query(reserve);
      // A shutdown that interrupts the reservation query rolls the write back.
      params.signal?.throwIfAborted();
      if (!result.rows[0]) throw new Error('Quota reservation returned no result');
      committing = mapQuotaReservationRow(result.rows[0]);
      await client.query({ text: 'COMMIT', ...controlTimeout });
      return committing;
    } catch (error) {
      if (committing) {
        discardClient = true;
      } else if (transactionStarted) {
        try {
          await client.query({ text: 'ROLLBACK', ...controlTimeout });
        } catch {
          discardClient = true;
        }
      } else {
        discardClient = true;
      }
      if (committing?.allowed && committing.status === 'reserved') {
        // The server may have committed even though its reply was lost.
        client.release(true);
        released = true;
        await this.releaseUnconfirmedAdmission(params.idempotencyKey);
      }
      throw error;
    } finally {
      if (!released) client.release(discardClient);
    }
  }

  private async releaseUnconfirmedAdmission(idempotencyKey: string): Promise<void> {
    const query = {
      text: 'SELECT public.release_unconfirmed_quota_admission($1) AS released',
      values: [idempotencyKey],
      query_timeout: QUOTA_QUERY_TIMEOUT_MS
    };
    try {
      const result = await this.queryQuotaBeforeDeadline(query, QUOTA_QUERY_TIMEOUT_MS);
      if (result.rows[0]?.released) return;
      throw new Error('Quota release did not confirm the reservation');
    } catch (error) {
      logger.warn('Unconfirmed quota admission requires expiry reconciliation', {
        reservationKeyHash: createHash('sha256').update(idempotencyKey).digest('hex'),
        errorType: error instanceof Error ? error.name : 'unknown'
      });
    }
  }

  async cancelUndispatchedQuotaUsage(idempotencyKey: string): Promise<void> {
    const query = {
      text: 'SELECT public.cancel_undispatched_quota_usage($1) AS released',
      values: [idempotencyKey],
      query_timeout: QUOTA_QUERY_TIMEOUT_MS
    };
    const result = await this.pool.query<{ released: boolean }>(query);
    if (!result.rows[0]?.released)
      throw new Error('Could not confirm undispatched quota cancellation');
  }

  async markQuotaUsageAttempted(
    idempotencyKey: string,
    journaled = false
  ): Promise<QuotaReservationLifecycleRow> {
    const query = {
      text: journaled
        ? 'SELECT * FROM public.mark_journaled_provider_quota_attempted($1)'
        : 'SELECT * FROM mark_quota_usage_attempted($1)',
      values: [idempotencyKey],
      query_timeout: QUOTA_QUERY_TIMEOUT_MS
    };
    const result = await this.pool.query(query);
    if (!result.rows[0]) {
      throw new Error('Quota attempt transition returned no result');
    }
    return mapQuotaLifecycleRow(result.rows[0]);
  }

  async commitQuotaUsage(
    idempotencyKey: string,
    actualAmount: number,
    queryTimeoutMs = QUOTA_QUERY_TIMEOUT_MS,
    totalTimeoutMs?: number
  ): Promise<QuotaReservationLifecycleRow> {
    const text = 'SELECT * FROM commit_quota_usage($1, $2)';
    const values = [idempotencyKey, actualAmount];
    // On read timeout pg-pool removes the checked-out connection.
    const query = { text, values, query_timeout: queryTimeoutMs };
    const result =
      totalTimeoutMs === undefined
        ? await this.pool.query(query)
        : await this.queryQuotaBeforeDeadline(query, totalTimeoutMs);
    if (!result.rows[0]) {
      throw new Error('Quota commit returned no result');
    }
    return mapQuotaLifecycleRow(result.rows[0]);
  }

  private async queryQuotaBeforeDeadline(
    query: { text: string; values: (string | number)[]; query_timeout: number },
    timeoutMs: number
  ) {
    const deadline = performance.now() + timeoutMs;
    const connection = this.pool.connect();
    const expired = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => expired.reject(new Error('Quota connection timed out')),
      timeoutMs
    );
    let client;
    try {
      client = await Promise.race([connection, expired.promise]);
    } catch (error) {
      // A pending pool checkout cannot be canceled. Release it without querying
      // when it eventually completes.
      void connection.then(
        lateClient => lateClient.release(),
        () => {}
      );
      throw error;
    } finally {
      clearTimeout(timer);
    }

    let failed = true;
    try {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw new Error('Quota connection timed out');
      const boundedQuery = { ...query, query_timeout: Math.min(remaining, query.query_timeout) };
      const result = await client.query(boundedQuery);
      failed = false;
      return result;
    } finally {
      client.release(failed);
    }
  }

  async getVoiceQuotaDatabaseId(): Promise<string> {
    const query = {
      text: 'SELECT database_id FROM public.voice_quota_database_identity WHERE singleton',
      query_timeout: 5_000
    };
    const result = await this.pool.query<{ database_id: string }>(query);
    const id = result.rows[0]?.database_id;
    if (!id) throw new Error('Voice quota database identity is missing');
    return id;
  }

  async getQuotaKeysForGuild(guildId: string, keys: string[]): Promise<Set<string>> {
    const query = {
      text: `SELECT idempotency_key FROM public.quota_usage_reservations
             WHERE guild_id = $1 AND idempotency_key = ANY($2::text[])`,
      values: [guildId, keys],
      query_timeout: QUOTA_QUERY_TIMEOUT_MS
    };
    const result = await this.pool.query<{ idempotency_key: string }>(query);
    return new Set(result.rows.map(row => row.idempotency_key));
  }

  async recoverVoiceQuotaStart(key: string, fallback: number): Promise<boolean> {
    const query = {
      text: 'SELECT public.recover_voice_quota_start($1, $2) AS settled',
      values: [key, fallback],
      query_timeout: 5_000
    };
    const result = await this.pool.query<{ settled: boolean }>(query);
    return result.rows[0]?.settled === true;
  }

  async getVoiceQuotaReservation(key: string): Promise<{
    status: QuotaReservationLifecycleRow['status'];
    actualAmount: number | null;
  } | null> {
    const query = {
      text: `SELECT status, actual_amount FROM public.quota_usage_reservations
             WHERE idempotency_key = $1 AND resource = 'voice_minutes'`,
      values: [key],
      query_timeout: QUOTA_QUERY_TIMEOUT_MS
    };
    const result = await this.pool.query<{
      status: QuotaReservationLifecycleRow['status'];
      actual_amount: number | null;
    }>(query);
    const row = result.rows[0];
    return row ? { status: row.status, actualAmount: row.actual_amount } : null;
  }

  async recoverUnstartedProviderQuota(key: string): Promise<boolean> {
    const query = {
      text: 'SELECT public.recover_unstarted_provider_quota($1) AS settled',
      values: [key],
      query_timeout: QUOTA_QUERY_TIMEOUT_MS
    };
    const result = await this.pool.query<{ settled: boolean }>(query);
    return result.rows[0]?.settled === true;
  }

  async settleAuthorizedProviderQuota(
    key: string
  ): Promise<
    'settled' | 'pending' | 'unverified_image' | 'unverified_provider' | 'unexpected_resource'
  > {
    const query = {
      text: `SELECT status, resource, reported_actual_amount,
                    expires_at <= NOW() AS expired
               FROM public.quota_usage_reservations WHERE idempotency_key = $1`,
      values: [key],
      query_timeout: QUOTA_QUERY_TIMEOUT_MS
    };
    const result = await this.pool.query<{
      status: QuotaReservationLifecycleRow['status'];
      resource: QuotaUsageResource;
      reported_actual_amount: number | null;
      expired: boolean;
    }>(query);
    const reservation = result.rows[0];
    // A scoped login cannot distinguish an unreadable reservation from an absent one.
    if (!reservation) return 'pending';
    if (reservation.status === 'released' || reservation.status === 'committed') return 'settled';
    if (!reservation.expired || reservation.status !== 'attempted') return 'pending';
    if (reservation.resource === 'voice_minutes') return 'unexpected_resource';
    // A terminal SQLite measurement can arrive during this query or a lease handoff.
    if (reservation.reported_actual_amount === null)
      return reservation.resource === 'images' ? 'unverified_image' : 'unverified_provider';
    const settlement = await this.commitQuotaUsage(key, reservation.reported_actual_amount);
    if (
      settlement.status !== 'committed' ||
      settlement.actualAmount !== reservation.reported_actual_amount
    )
      throw new Error('Authorized provider quota did not settle');
    return 'settled';
  }

  async recordQuotaUsageActual(idempotencyKey: string, actualAmount: number): Promise<void> {
    const query = {
      text: 'SELECT record_quota_usage_actual($1, $2) AS actual_amount',
      values: [idempotencyKey, actualAmount],
      query_timeout: QUOTA_QUERY_TIMEOUT_MS
    };
    const result = await this.pool.query(query);
    if (asFiniteQuotaNumber(result.rows[0]?.actual_amount, -1) !== actualAmount) {
      throw new Error('Quota actual-usage transition returned an unexpected amount');
    }
  }

  async releaseQuotaUsage(
    idempotencyKey: string,
    reason: string,
    totalTimeoutMs?: number
  ): Promise<QuotaReservationLifecycleRow> {
    const query = {
      text: 'SELECT * FROM release_quota_usage($1, $2)',
      values: [idempotencyKey, reason],
      query_timeout: QUOTA_QUERY_TIMEOUT_MS
    };
    const result =
      totalTimeoutMs === undefined
        ? await this.pool.query(query)
        : await this.queryQuotaBeforeDeadline(query, totalTimeoutMs);
    if (!result.rows[0]) {
      throw new Error('Quota release returned no result');
    }
    return mapQuotaLifecycleRow(result.rows[0]);
  }

  async releaseRejectedImageQuotaUsage(
    idempotencyKey: string,
    guildId: string,
    userId: string,
    evidence: { status: 400 | 404; code: 'model_not_found'; requestId: string }
  ): Promise<QuotaReservationLifecycleRow> {
    const query = {
      text: 'SELECT * FROM release_rejected_image_quota_usage($1, $2, $3, $4, $5, $6)',
      values: [idempotencyKey, guildId, userId, evidence.status, evidence.code, evidence.requestId],
      query_timeout: QUOTA_QUERY_TIMEOUT_MS
    };
    const result = await this.pool.query(query);
    if (!result.rows[0]) throw new Error('Rejected image quota release returned no result');
    return mapQuotaLifecycleRow(result.rows[0]);
  }

  async reconcileQuotaUsageReservations(
    limit = 100,
    scope?: { guildId?: string; after?: QuotaReconciliationCursor }
  ): Promise<{
    released: number;
    committed: number;
    processed: number;
    failed: number;
    cursor?: QuotaReconciliationCursor;
  }> {
    const query = {
      text: 'SELECT * FROM public.reconcile_expired_quota_reservation_page($1, $2, $3, $4)',
      values: [
        limit,
        scope?.guildId ?? null,
        scope?.after?.expiry ?? null,
        scope?.after?.key ?? null
      ],
      query_timeout: 15_000
    };
    const result = await this.pool.query(query);
    const row = result.rows[0] ?? {};
    return {
      released: asFiniteQuotaNumber(row.released),
      committed: asFiniteQuotaNumber(row.committed),
      processed: asFiniteQuotaNumber(row.processed),
      failed: asFiniteQuotaNumber(row.failed),
      ...(typeof row.next_expiry === 'string' && typeof row.next_key === 'string'
        ? { cursor: { expiry: row.next_expiry, key: row.next_key } }
        : {})
    };
  }

  async getQuotaReservationBacklog(guildId?: string): Promise<{
    reserved: number;
    attempted: number;
    staleAttempted: number;
    oldestAttemptedSeconds: number;
  }> {
    const query = {
      text: `
      SELECT
        count(*) FILTER (WHERE status = 'reserved') AS reserved,
        count(*) FILTER (WHERE status = 'attempted') AS attempted,
        count(*) FILTER (WHERE status = 'attempted' AND expires_at <= NOW()) AS stale_attempted,
        COALESCE(max(EXTRACT(EPOCH FROM NOW() - attempted_at))
          FILTER (WHERE status = 'attempted'), 0) AS oldest_attempted_seconds
      FROM public.quota_usage_reservations
      WHERE status IN ('reserved', 'attempted') AND ($1::text IS NULL OR guild_id = $1)
      `,
      values: [guildId ?? null],
      query_timeout: 5_000
    };
    const result = await this.pool.query(query);
    const row = result.rows[0] ?? {};
    return {
      reserved: asFiniteQuotaNumber(row.reserved),
      attempted: asFiniteQuotaNumber(row.attempted),
      staleAttempted: asFiniteQuotaNumber(row.stale_attempted),
      oldestAttemptedSeconds: asFiniteQuotaNumber(row.oldest_attempted_seconds)
    };
  }

  /**
   * Log quota accuracy for estimate tuning (7-day rolling analysis)
   */
  async logQuotaAccuracy(
    guildId: string,
    userId: string,
    inputLength: number,
    estimatedTokens: number,
    actualTokens: number
  ): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO quota_accuracy_log (guild_id, user_id, input_length, estimated_tokens, actual_tokens)
         VALUES ($1, $2, $3, $4, $5)`,
        [guildId, userId, inputLength, estimatedTokens, actualTokens]
      );
    } catch (error) {
      logger.warn('Failed to log quota accuracy:', error);
    }
  }

  /**
   * Get accuracy stats for estimate tuning (7-day rolling average)
   */
  async getQuotaAccuracyStats(days: number = 7): Promise<{
    avgRatio: number | null;
    sampleCount: number;
    stdDev: number | null;
  }> {
    const result = await this.pool.query(`SELECT * FROM get_accuracy_stats($1)`, [days]);

    if (result.rows.length === 0) {
      return { avgRatio: null, sampleCount: 0, stdDev: null };
    }

    const row = result.rows[0];
    return {
      avgRatio: row.avg_ratio ? parseFloat(row.avg_ratio) : null,
      sampleCount: parseInt(row.sample_count) || 0,
      stdDev: row.std_dev ? parseFloat(row.std_dev) : null
    };
  }

  /**
   * Mark a user for reset notification (called when quota is exhausted)
   */
  async markUserForResetNotification(
    guildId: string,
    userId: string,
    channelId: string
  ): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO quota_reset_notifications (guild_id, user_id, channel_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (guild_id, user_id) DO UPDATE SET
           channel_id = EXCLUDED.channel_id,
           exhausted_at = NOW()`,
        [guildId, userId, channelId]
      );
    } catch (error) {
      logger.warn('Failed to mark user for reset notification:', error);
    }
  }

  /**
   * Get users needing reset notification (quota has reset since exhaustion)
   */
  async getUsersNeedingResetNotification(): Promise<
    Array<{
      guildId: string;
      userId: string;
      channelId: string;
      exhaustedAt: Date;
    }>
  > {
    const result = await this.pool.query(`SELECT * FROM get_users_needing_reset_notification()`);

    return result.rows.map(
      (row: { guild_id: string; user_id: string; channel_id: string; exhausted_at: string }) => ({
        guildId: row.guild_id,
        userId: row.user_id,
        channelId: row.channel_id,
        exhaustedAt: new Date(row.exhausted_at)
      })
    );
  }

  /**
   * Clear reset notification after it's been sent
   */
  async clearResetNotification(guildId: string, userId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM quota_reset_notifications WHERE guild_id = $1 AND user_id = $2`,
      [guildId, userId]
    );
  }

  async getQuotaOverrideCooldown(
    guildId: string,
    adminUserId: string
  ): Promise<{
    allowed: boolean;
    lastAppliedAt: Date | null;
    nextAvailableAt: Date | null;
  }> {
    const result = await this.pool.query(
      `SELECT MAX(applied_at) as last_applied_at
       FROM quota_override_audit
       WHERE guild_id = $1 AND admin_user_id = $2`,
      [guildId, adminUserId]
    );

    const rawLastAppliedAt = result.rows[0]?.last_applied_at;
    if (!rawLastAppliedAt) {
      return {
        allowed: true,
        lastAppliedAt: null,
        nextAvailableAt: null
      };
    }

    const lastAppliedAt = new Date(rawLastAppliedAt);
    const nextAvailableAt = new Date(lastAppliedAt.getTime() + 24 * 60 * 60 * 1000);
    const allowed = Date.now() >= nextAvailableAt.getTime();

    return {
      allowed,
      lastAppliedAt,
      nextAvailableAt
    };
  }

  async applyQuotaOverride(
    guildId: string,
    adminUserId: string,
    targetUserId?: string
  ): Promise<{
    affectedUsers: number;
    usageDate: string;
  }> {
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');

      // The cooldown spans calendar days. Serialize it independently of daily usage rows.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('quota-override:' || $1::text || ':' || $2::text, 0))",
        [guildId, adminUserId]
      );
      await client.query(
        `INSERT INTO guild_daily_usage (guild_id, usage_date)
         VALUES ($1, ${QUOTA_LOCAL_DATE_SQL}) ON CONFLICT DO NOTHING`,
        [guildId]
      );
      // Reservation and settlement also acquire the guild row before any user rows.
      await client.query(
        `SELECT guild_id FROM guild_daily_usage
         WHERE guild_id = $1 AND usage_date = ${QUOTA_LOCAL_DATE_SQL} FOR UPDATE`,
        [guildId]
      );

      const cooldownResult = await client.query(
        `SELECT MAX(applied_at) as last_applied_at
         FROM quota_override_audit
         WHERE guild_id = $1 AND admin_user_id = $2`,
        [guildId, adminUserId]
      );

      const rawLastAppliedAt = cooldownResult.rows[0]?.last_applied_at;
      if (rawLastAppliedAt) {
        const lastAppliedAt = new Date(rawLastAppliedAt);
        const nextAvailableAt = new Date(lastAppliedAt.getTime() + 24 * 60 * 60 * 1000);
        if (Date.now() < nextAvailableAt.getTime()) {
          throw new Error(`Admin override cooldown active until ${nextAvailableAt.toISOString()}`);
        }
      }

      const usageDateResult = await client.query(
        `SELECT ${QUOTA_LOCAL_DATE_SQL}::text as usage_date`
      );
      const usageDate = usageDateResult.rows[0]?.usage_date || '';

      let affectedUsers = 0;

      if (targetUserId) {
        const resetResult = await client.query(
          `UPDATE usage_tracking
           SET text_tokens_used = 0,
               images_used = 0,
               voice_minutes_used = 0,
               vision_tokens_used = 0,
               video_tokens_used = 0,
               updated_at = NOW()
           WHERE guild_id = $1
             AND user_id = $2
             AND usage_date = ${QUOTA_LOCAL_DATE_SQL}`,
          [guildId, targetUserId]
        );
        affectedUsers = resetResult.rowCount ?? 0;
      } else {
        const resetResult = await client.query(
          `UPDATE usage_tracking
           SET text_tokens_used = 0,
               images_used = 0,
               voice_minutes_used = 0,
               vision_tokens_used = 0,
               video_tokens_used = 0,
               updated_at = NOW()
           WHERE guild_id = $1
             AND usage_date = ${QUOTA_LOCAL_DATE_SQL}`,
          [guildId]
        );
        affectedUsers = resetResult.rowCount ?? 0;
      }

      const aggregateResult = await client.query(
        `SELECT
           COALESCE(SUM(text_tokens_used), 0)::bigint as total_text_tokens,
           COALESCE(SUM(images_used), 0)::bigint as total_images,
           COALESCE(SUM(voice_minutes_used), 0)::bigint as total_voice_minutes,
           COALESCE(SUM(vision_tokens_used), 0)::bigint as total_vision_tokens,
           COALESCE(SUM(video_tokens_used), 0)::bigint as total_video_tokens
         FROM usage_tracking
         WHERE guild_id = $1 AND usage_date = ${QUOTA_LOCAL_DATE_SQL}`,
        [guildId]
      );

      const aggregate = aggregateResult.rows[0] || {
        total_text_tokens: 0,
        total_images: 0,
        total_voice_minutes: 0,
        total_vision_tokens: 0,
        total_video_tokens: 0
      };

      await client.query(
        `INSERT INTO guild_daily_usage (
           guild_id,
           usage_date,
           total_text_tokens,
           total_images,
           total_voice_minutes,
           total_vision_tokens,
           total_video_tokens,
           updated_at
         ) VALUES (
           $1,
           ${QUOTA_LOCAL_DATE_SQL},
           $2,
           $3,
           $4,
           $5,
           $6,
           NOW()
         )
         ON CONFLICT (guild_id, usage_date) DO UPDATE SET
           total_text_tokens = EXCLUDED.total_text_tokens,
           total_images = EXCLUDED.total_images,
           total_voice_minutes = EXCLUDED.total_voice_minutes,
           total_vision_tokens = EXCLUDED.total_vision_tokens,
           total_video_tokens = EXCLUDED.total_video_tokens,
           updated_at = NOW()`,
        [
          guildId,
          Number(aggregate.total_text_tokens) || 0,
          Number(aggregate.total_images) || 0,
          Number(aggregate.total_voice_minutes) || 0,
          Number(aggregate.total_vision_tokens) || 0,
          Number(aggregate.total_video_tokens) || 0
        ]
      );

      await client.query(
        `INSERT INTO quota_override_audit (guild_id, admin_user_id, target_user_id, scope, usage_date)
         VALUES ($1, $2, $3, $4, ${QUOTA_LOCAL_DATE_SQL})`,
        [guildId, adminUserId, targetUserId ?? null, targetUserId ? 'user' : 'all']
      );

      await client.query('COMMIT');

      return {
        affectedUsers,
        usageDate
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get guild quota stats for admin view
   */
  async getGuildQuotaStats(guildId: string): Promise<{
    textTokensUsed: number;
    imagesUsed: number;
    voiceMinutesUsed: number;
    visionTokensUsed: number;
    videoTokensUsed: number;
    uniqueUsers: number;
    pendingResetNotifications: number;
  }> {
    const result = await this.pool.query(`SELECT * FROM get_guild_quota_stats($1)`, [guildId]);

    if (result.rows.length === 0) {
      return {
        textTokensUsed: 0,
        imagesUsed: 0,
        voiceMinutesUsed: 0,
        visionTokensUsed: 0,
        videoTokensUsed: 0,
        uniqueUsers: 0,
        pendingResetNotifications: 0
      };
    }

    const row = result.rows[0];
    return {
      textTokensUsed: parseInt(row.text_tokens_used) || 0,
      imagesUsed: parseInt(row.images_used) || 0,
      voiceMinutesUsed: parseInt(row.voice_minutes_used) || 0,
      visionTokensUsed: parseInt(row.vision_tokens_used) || 0,
      videoTokensUsed: parseInt(row.video_tokens_used) || 0,
      uniqueUsers: parseInt(row.unique_users) || 0,
      pendingResetNotifications: parseInt(row.pending_reset_notifications) || 0
    };
  }

  /**
   * Cleanup old accuracy logs (>30 days) and usage data (>90 days)
   */
  async cleanupOldData(): Promise<{
    accuracyLogsDeleted: number;
    usageDeleted: number;
    guildUsageDeleted: number;
  }> {
    // Cleanup accuracy logs
    const accuracyResult = await this.pool.query(`SELECT cleanup_old_accuracy_logs(30) as deleted`);
    const accuracyLogsDeleted = accuracyResult.rows[0]?.deleted ?? 0;

    // Cleanup usage data
    const usageResult = await this.pool.query(`SELECT * FROM cleanup_old_usage(90)`);
    const usageRow = usageResult.rows[0] ?? {};

    return {
      accuracyLogsDeleted,
      usageDeleted: usageRow.usage_deleted ?? 0,
      guildUsageDeleted: usageRow.guild_usage_deleted ?? 0
    };
  }

  /**
   * Verify quota data integrity on startup
   */
  async verifyQuotaDataIntegrity(): Promise<void> {
    // Check for guilds with NULL quota values
    const nullQuotas = await this.pool.query(
      `SELECT guild_id FROM guild_quotas 
       WHERE daily_text_tokens IS NULL 
          OR daily_images IS NULL 
          OR daily_voice_minutes IS NULL
          OR daily_video_tokens IS NULL`
    );

    if (nullQuotas.rows.length > 0) {
      logger.warn(`Found ${nullQuotas.rows.length} guilds with NULL quota values`);
    }

    // Check that global role tier quotas exist
    const globalQuotas = await this.pool.query(
      `SELECT role_tier FROM role_tier_quotas WHERE guild_id IS NULL`
    );

    const expectedTiers = ['admin', 'moderator', 'trusted', 'member', 'restricted'];
    const existingTiers = globalQuotas.rows.map((r: { role_tier: string }) => r.role_tier);
    const missingTiers = expectedTiers.filter(t => !existingTiers.includes(t));

    if (missingTiers.length > 0) {
      logger.warn(`Missing global role tier quotas for: ${missingTiers.join(', ')}`);
    }

    logger.info('Quota data integrity check completed');
  }
}
