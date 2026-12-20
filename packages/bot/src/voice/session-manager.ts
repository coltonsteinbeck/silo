import { once } from 'node:events';
import {
  type joinVoiceChannel,
  VoiceConnection,
  VoiceConnectionStatus,
  entersState,
  DiscordGatewayAdapterCreator
} from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import { performance } from 'node:perf_hooks';
import { logger } from '@silo/core';
import { RealtimeSession } from './realtime-session';
import { guildVoiceCoordinator, type GuildVoiceLeaseToken } from './guild-voice-coordinator';
import { isVoiceReadyInChannel, joinSiloVoiceChannel } from './join-voice-channel';

interface ActiveSpeaker {
  session: RealtimeSession;
  stop: () => Promise<void>;
}

interface SessionInfo {
  connection: VoiceConnection;
  activeSpeakers: Map<string, ActiveSpeaker>;
  guildId: string;
  channelId: string;
  reportedChannelId: string | null;
  leaseToken: GuildVoiceLeaseToken;
  checkConnectionState: () => void;
  detachConnectionListeners: () => void;
}

export interface VoiceSessionRuntimeDependencies {
  joinVoice: typeof joinVoiceChannel;
  waitForState: (
    connection: VoiceConnection,
    status: VoiceConnectionStatus,
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<VoiceConnection>;
  createRealtimeSession?: (
    ...args: ConstructorParameters<typeof RealtimeSession>
  ) => RealtimeSession;
}

const defaultRuntime: VoiceSessionRuntimeDependencies = {
  joinVoice: joinSiloVoiceChannel,
  waitForState: (connection, status, timeoutMs, signal) =>
    entersState(connection, status, signal ?? timeoutMs)
};

const monitoredConnections = new WeakSet<VoiceConnection>();

function isSessionReady(session: SessionInfo): boolean {
  return (
    session.reportedChannelId === session.channelId &&
    isVoiceReadyInChannel(session.connection, session.channelId)
  );
}

export class VoiceSessionConflictError extends Error {}

/**
 * Manages voice connections and realtime sessions across guilds.
 * Each guild has one speaker and one subscribed audio player.
 */
export class VoiceSessionManager {
  private sessions: Map<string, SessionInfo> = new Map(); // guildId -> SessionInfo
  private shuttingDown = false;
  private readonly joinShutdown = new AbortController();

  constructor(
    private readonly runtime: VoiceSessionRuntimeDependencies = defaultRuntime,
    private readonly reconnectGraceMs = 5_000
  ) {}

  /**
   * Check if a guild has an active voice session
   */
  hasSession(guildId: string): boolean {
    return this.sessions.has(guildId);
  }

  /**
   * Check if a user is actively speaking in a guild
   */
  isUserSpeaking(guildId: string, userId: string, expected?: RealtimeSession): boolean {
    const speaker = this.sessions.get(guildId)?.activeSpeakers.get(userId);
    return Boolean(speaker && (!expected || speaker.session === expected));
  }

  isReadyForSpeaker(guildId: string, userId: string, expected: RealtimeSession): boolean {
    const state = this.sessions.get(guildId);
    return Boolean(
      state && state.activeSpeakers.get(userId)?.session === expected && isSessionReady(state)
    );
  }

  /**
   * Get active speaker count for a guild
   */
  getActiveSpeakerCount(guildId: string): number {
    const session = this.sessions.get(guildId);
    return session?.activeSpeakers.size ?? 0;
  }

  /**
   * Join a voice channel and prepare for realtime sessions
   */
  async joinChannel(
    channel: VoiceBasedChannel,
    onCreated?: (rollbackIfUnused: () => Promise<void>) => void
  ): Promise<VoiceConnection> {
    if (this.shuttingDown) throw new Error('Voice is shutting down.');
    const guildId = channel.guild.id;

    // Check if already in this channel
    const existing = this.sessions.get(guildId);
    if (existing && existing.channelId === channel.id) {
      return existing.connection;
    }

    if (existing) {
      throw new VoiceSessionConflictError(
        'A voice conversation is already active in another channel. Join that channel or wait for it to end.'
      );
    }

    const reservation = guildVoiceCoordinator.reserveExclusive(guildId, 'speech', channel.id);
    if (!reservation.acquired) {
      const activityName =
        reservation.conflictType === 'radio' ? 'radio playback' : 'another voice session';
      throw new VoiceSessionConflictError(
        `Cannot start voice chat because ${activityName} is active. Wait for it to end and try again.`
      );
    }

    let connection: VoiceConnection;
    try {
      connection = this.runtime.joinVoice({
        channelId: channel.id,
        guildId: channel.guild.id,
        // Type cast needed due to discord.js/voice version mismatch
        adapterCreator: channel.guild
          .voiceAdapterCreator as unknown as DiscordGatewayAdapterCreator,
        selfDeaf: false,
        selfMute: false
      });
    } catch (error) {
      guildVoiceCoordinator.release(guildId, reservation.token);
      throw error;
    }
    const abandon = () => {
      const released = guildVoiceCoordinator.release(guildId, reservation.token);
      if (
        (released || !guildVoiceCoordinator.getActiveActivity(guildId)) &&
        connection.state.status !== VoiceConnectionStatus.Destroyed
      ) {
        connection.destroy();
      }
    };

    logger.debug('[VoiceSessionManager] Joining Discord voice', { state: connection.state.status });
    // Keep one error handler while the Discord connection remains reusable.
    if (!monitoredConnections.has(connection)) {
      monitoredConnections.add(connection);
      connection.on('stateChange', (oldState, newState) => {
        logger.debug('[VoiceSessionManager] Discord voice state changed', {
          previousState: oldState.status,
          state: newState.status
        });
      });
      connection.on('error', (error: Error) => {
        logger.error('[VoiceSessionManager] Connection error:', error);
      });
    }

    const destroyed = new AbortController();
    const abortDestroyed = () =>
      destroyed.abort(new Error('Discord voice connection was destroyed'));
    const onJoinStateChange = () => {
      if (connection.state.status === VoiceConnectionStatus.Destroyed) abortDestroyed();
    };
    connection.on('stateChange', onJoinStateChange);
    const signal = AbortSignal.any([
      destroyed.signal,
      this.joinShutdown.signal,
      AbortSignal.timeout(30_000)
    ]);
    try {
      onJoinStateChange();
      signal.throwIfAborted();
      await this.runtime.waitForState(connection, VoiceConnectionStatus.Ready, 30_000, signal);
      while (!isVoiceReadyInChannel(connection, channel.id)) {
        signal.throwIfAborted();
        await once(connection, 'stateChange', { signal });
      }
      logger.info('[VoiceSessionManager] Discord voice ready');
    } catch (error) {
      logger.error('[VoiceSessionManager] Discord voice did not become ready', {
        state: connection.state.status
      });
      abandon();
      throw new Error('Failed to connect to Discord voice before the timeout.', { cause: error });
    } finally {
      connection.off('stateChange', onJoinStateChange);
    }

    if (this.shuttingDown || !isVoiceReadyInChannel(connection, channel.id)) {
      abandon();
      throw new Error(
        this.shuttingDown ? 'Voice is shutting down.' : 'Discord voice connection changed channels.'
      );
    }

    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    const clearReconnectTimer = () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    };
    const onConnectionStateChange = () => {
      if (this.sessions.get(guildId) !== sessionInfo) return;
      if (isSessionReady(sessionInfo)) {
        clearReconnectTimer();
        return;
      }
      reconnectTimer ??= setTimeout(() => {
        reconnectTimer = undefined;
        if (this.sessions.get(guildId) !== sessionInfo || isSessionReady(sessionInfo)) {
          return;
        }
        this.cleanup(guildId, sessionInfo);
        if (
          connection.state.status !== VoiceConnectionStatus.Destroyed &&
          !guildVoiceCoordinator.getActiveActivity(guildId)
        ) {
          connection.destroy();
        }
      }, this.reconnectGraceMs);
      reconnectTimer.unref();
    };
    const onDestroyed = () => this.cleanup(guildId, sessionInfo);
    const sessionInfo: SessionInfo = {
      connection,
      activeSpeakers: new Map(),
      guildId,
      channelId: channel.id,
      reportedChannelId: channel.id,
      leaseToken: reservation.token,
      checkConnectionState: onConnectionStateChange,
      detachConnectionListeners: () => {
        connection.off('stateChange', onConnectionStateChange);
        connection.off(VoiceConnectionStatus.Destroyed, onDestroyed);
        clearReconnectTimer();
      }
    };
    if (!guildVoiceCoordinator.commit(guildId, reservation.token, sessionInfo)) {
      abandon();
      throw new Error('Voice session ownership changed before the connection became ready.');
    }
    this.sessions.set(guildId, sessionInfo);

    connection.on('stateChange', onConnectionStateChange);
    connection.on(VoiceConnectionStatus.Destroyed, onDestroyed);

    onCreated?.(async () => {
      if (this.sessions.get(guildId) === sessionInfo && sessionInfo.activeSpeakers.size === 0) {
        await this.leaveGuild(guildId);
      }
    });
    return connection;
  }

  /**
   * Start a realtime session for a specific user in a guild
   */
  async startSpeaking(
    guildId: string,
    userId: string,
    apiKey: string,
    options?: {
      voice?: string;
      instructions?: string;
      managedVoicePrompt?: string;
      assistantSafetyPolicy?: 'standard' | 'contextual_banter';
      onAudioResponse?: (audio: Buffer) => void;
      maxDurationMs?: number;
      beforeConnect?: () => Promise<void>;
      authorizeConnection?: () => void;
      beforeAttach?: () => void;
      onEnd?: (durationMs: number, shuttingDown: boolean) => void;
    }
  ): Promise<RealtimeSession> {
    if (this.shuttingDown) throw new Error('Voice is shutting down.');
    const sessionInfo = this.sessions.get(guildId);
    if (!sessionInfo) {
      throw new Error('No voice connection in this guild. Join a voice channel first.');
    }

    if (sessionInfo.activeSpeakers.size > 0) {
      throw new VoiceSessionConflictError(
        'Voice chat already has an active speaker. Wait for that session to end.'
      );
    }
    if (!isSessionReady(sessionInfo)) {
      throw new Error('Voice connection changed before speech started.');
    }

    let startedAt: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let endRecorded = false;
    const recordEnd = () => {
      if (startedAt === undefined || endRecorded) return;
      endRecorded = true;
      try {
        options?.onEnd?.(performance.now() - startedAt, this.shuttingDown);
      } catch (error) {
        logger.error('Could not persist measured voice quota', {
          errorType: error instanceof Error ? error.name : 'unknown'
        });
      }
    };
    const finish = () => {
      if (timer) clearTimeout(timer);
      recordEnd();
      if (sessionInfo.activeSpeakers.get(userId) === speaker) {
        sessionInfo.activeSpeakers.delete(userId);
        if (sessionInfo.activeSpeakers.size === 0 && this.sessions.get(guildId) === sessionInfo) {
          void this.leaveGuild(guildId).catch(() => {});
        }
      }
    };
    const createRealtimeSession =
      this.runtime.createRealtimeSession ?? ((...args) => new RealtimeSession(...args));
    const realtimeSession = createRealtimeSession(apiKey, userId, {
      guildId,
      voice: options?.voice || 'alloy',
      instructions: options?.instructions,
      managedVoicePrompt: options?.managedVoicePrompt,
      assistantSafetyPolicy: options?.assistantSafetyPolicy,
      onAudioResponse:
        options?.onAudioResponse ||
        (_audio => {
          // Default: play through the connection
          this.playAudio(guildId, _audio);
        }),
      onError: (error: Error) => {
        logger.error(`[Voice] Realtime session error for user ${userId}:`, error);
        void speaker.stop().catch(() => {});
      },
      onClose: () => {
        finish();
      }
    });
    let stopping: Promise<void> | undefined;
    const speaker = {
      session: realtimeSession,
      stop: () => {
        recordEnd();
        return (stopping ??= Promise.resolve()
          .then(() => realtimeSession.disconnect())
          .then(() => undefined)
          .finally(finish));
      }
    };
    sessionInfo.activeSpeakers.set(userId, speaker);
    try {
      await options?.beforeConnect?.();
      if (stopping || this.sessions.get(guildId) !== sessionInfo || !isSessionReady(sessionInfo)) {
        throw new Error('Voice connection changed before speech started.');
      }
      options?.authorizeConnection?.();
      startedAt = performance.now();
      if (options?.maxDurationMs) {
        timer = setTimeout(() => void speaker.stop().catch(() => {}), options.maxDurationMs);
        timer.unref();
      }
      await realtimeSession.connect();
      if (
        stopping ||
        this.sessions.get(guildId) !== sessionInfo ||
        sessionInfo.activeSpeakers.get(userId) !== speaker ||
        !isSessionReady(sessionInfo)
      ) {
        throw new Error('Voice connection stopped before speech started.');
      }
      options?.beforeAttach?.();
      realtimeSession.attachConnection(sessionInfo.connection);
      return realtimeSession;
    } catch (error) {
      await speaker.stop().catch(() => {});
      finish();
      throw error;
    }
  }

  handleBotVoiceState(guildId: string, channelId: string | null): void {
    const sessionInfo = this.sessions.get(guildId);
    if (!sessionInfo) return;
    sessionInfo.reportedChannelId = channelId;
    if (channelId === null || sessionInfo.channelId === channelId) {
      sessionInfo.checkConnectionState();
      return;
    }
    const { connection } = sessionInfo;
    this.cleanup(guildId, sessionInfo);
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
  }

  handleRequesterVoiceState(guildId: string, userId: string, channelId: string | null): void {
    const sessionInfo = this.sessions.get(guildId);
    if (!sessionInfo || sessionInfo.channelId === channelId) return;
    const speaker = sessionInfo.activeSpeakers.get(userId);
    if (speaker) {
      void this.stopSpeaking(guildId, userId, speaker.session).catch(error => {
        logger.error('[Voice] Could not end the departing speaker session', error);
      });
    }
  }

  /**
   * Stop a user's speaking session
   */
  async stopSpeaking(
    guildId: string,
    userId: string,
    expected?: RealtimeSession
  ): Promise<boolean> {
    const sessionInfo = this.sessions.get(guildId);
    if (!sessionInfo) return false;

    const speaker = sessionInfo.activeSpeakers.get(userId);
    if (!speaker || (expected && speaker.session !== expected)) return false;
    await speaker.stop();
    return true;
  }

  shutdown(): void {
    this.shuttingDown = true;
    this.joinShutdown.abort(new Error('Voice is shutting down.'));
    for (const { activeSpeakers } of this.sessions.values()) {
      for (const speaker of activeSpeakers.values()) {
        void speaker.stop().catch(() => {});
      }
    }
  }

  /**
   * Send audio data to a user's realtime session
   */
  sendAudio(guildId: string, userId: string, audio: Buffer): void {
    const sessionInfo = this.sessions.get(guildId);
    sessionInfo?.activeSpeakers.get(userId)?.session.sendAudio(audio);
  }

  /**
   * Play audio through the voice connection
   */
  private playAudio(_guildId: string, _audio: Buffer): void {
    // Audio playback is handled by the realtime session's audio player
    // This is a placeholder for custom audio routing if needed
  }

  /**
   * Leave a guild's voice channel and cleanup all sessions
   */
  async leaveGuild(guildId: string): Promise<void> {
    const sessionInfo = this.sessions.get(guildId);
    if (!sessionInfo) return;

    this.sessions.delete(guildId);
    sessionInfo.detachConnectionListeners();
    // Stop all active speakers while the guild voice lease still protects the connection.
    for (const [userId, speaker] of sessionInfo.activeSpeakers) {
      try {
        await speaker.stop();
      } catch (error) {
        logger.error(`[Voice] Error stopping session for user ${userId}:`, error);
      }
    }

    // Remove ownership before destroying because Destroyed can emit
    // synchronously and re-enter cleanup.
    if (!guildVoiceCoordinator.release(guildId, sessionInfo.leaseToken)) {
      guildVoiceCoordinator.stop(guildId, 'speech', sessionInfo);
    }
    sessionInfo.connection.destroy();
  }

  /**
   * Cleanup a guild's session (internal)
   */
  private cleanup(guildId: string, sessionInfo: SessionInfo): void {
    if (this.sessions.get(guildId) !== sessionInfo) return;

    this.sessions.delete(guildId);
    sessionInfo.detachConnectionListeners();

    // Stop all active speakers
    for (const speaker of sessionInfo.activeSpeakers.values()) {
      void speaker.stop().catch(() => {});
    }

    if (!guildVoiceCoordinator.release(guildId, sessionInfo.leaseToken)) {
      guildVoiceCoordinator.stop(guildId, 'speech', sessionInfo);
    }
  }

  /**
   * Get the voice connection for a guild
   */
  getConnection(guildId: string): VoiceConnection | undefined {
    return this.sessions.get(guildId)?.connection;
  }

  /**
   * Get all active guild IDs
   */
  getActiveGuildIds(): string[] {
    return Array.from(this.sessions.keys());
  }
}

// Singleton instance
export const voiceSessionManager = new VoiceSessionManager();
