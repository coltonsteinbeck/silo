import { Collection } from 'discord.js';
import { Command } from './types';
import { ViewMemoryCommand } from './memory/view';
import { UserMemorySetCommand } from './memory/user-set';
import { ServerMemorySetCommand } from './memory/server-set';
import { ClearMemoryCommand } from './memory/clear';
import { DrawCommand } from './draw';
import { VideoCommand } from './video';
import { ThreadCommand } from './thread';
import { DigestCommand } from './digest';
import { AdminCommand } from './admin';
import { ConfigCommand } from './config';
import { ModCommand } from './mod';
import { AnalyticsCommand } from './analytics';
import { SpeakCommand } from './speak';
import { StopSpeakingCommand } from './stopspeaking';
import { RadioCommand } from './radio';
import { FeedbackCommand } from './feedback';
import { HelpCommand } from './help';
import { SearchCommand } from './search';
import { createAgentGraphRuntimeConfig } from '../agent/config';
import { DatabaseAdapter, Config, type RateLimiter } from '@silo/core';
import { ProviderRegistry } from '../providers/registry';
import { AdminAdapter } from '../database/admin-adapter';
import { PermissionManager } from '../permissions/manager';
import { QuotaMiddleware } from '../middleware/quota';
import type { VoiceQuotaJournal } from '../voice/quota-journal';

export function createCommands(
  db: DatabaseAdapter,
  registry: ProviderRegistry,
  config: Config,
  adminDb: AdminAdapter,
  permissions: PermissionManager,
  quotaMiddleware?: QuotaMiddleware,
  shutdownSignal?: AbortSignal,
  resolvePromptHash?: (guildId: string) => Promise<string>,
  voiceQuotaJournal?: VoiceQuotaJournal,
  searchLimiter?: RateLimiter
): Collection<string, Command> {
  const commands = new Collection<string, Command>();

  // Memory commands
  const viewMemory = new ViewMemoryCommand(db, permissions);
  const userSetMemory = new UserMemorySetCommand(db, registry, quotaMiddleware);
  const serverSetMemory = new ServerMemorySetCommand(db, permissions, registry, quotaMiddleware);
  const clearMemory = new ClearMemoryCommand(db, permissions);

  commands.set(viewMemory.data.name, viewMemory);
  commands.set(userSetMemory.data.name, userSetMemory);
  commands.set(serverSetMemory.data.name, serverSetMemory);
  commands.set(clearMemory.data.name, clearMemory);

  const urlSecurity = {
    policy: config.security?.urlPolicy,
    adminDb
  };

  // Media generation
  const draw = new DrawCommand(registry, quotaMiddleware, urlSecurity, undefined, shutdownSignal);
  commands.set(draw.data.name, draw);

  const video = new VideoCommand(registry, quotaMiddleware, urlSecurity, undefined, shutdownSignal);
  commands.set(video.data.name, video);

  // Collaboration features
  const thread = new ThreadCommand(
    db,
    registry,
    quotaMiddleware,
    shutdownSignal,
    resolvePromptHash
  );
  commands.set(thread.data.name, thread);

  const digest = new DigestCommand(registry, quotaMiddleware, shutdownSignal);
  commands.set(digest.data.name, digest);

  // Admin commands
  const admin = new AdminCommand(adminDb, permissions);
  commands.set(admin.data.name, admin);

  const configCmd = new ConfigCommand(adminDb, permissions);
  commands.set(configCmd.data.name, configCmd);

  const mod = new ModCommand(adminDb, permissions);
  commands.set(mod.data.name, mod);

  const analytics = new AnalyticsCommand(adminDb, permissions);
  commands.set(analytics.data.name, analytics);

  // Voice commands
  const speak = new SpeakCommand(adminDb, quotaMiddleware, voiceQuotaJournal, shutdownSignal);
  commands.set(speak.data.name, speak);
  const stopSpeaking = new StopSpeakingCommand();
  commands.set(stopSpeaking.data.name, stopSpeaking);
  const radio = new RadioCommand();
  commands.set(radio.data.name, radio);

  // Feedback command
  const feedback = new FeedbackCommand(adminDb);
  commands.set(feedback.data.name, feedback);

  if (
    quotaMiddleware &&
    createAgentGraphRuntimeConfig().searchEnabled &&
    (registry.getWebSearchProvider('openai') || registry.getWebSearchProvider('xai'))
  ) {
    const search = new SearchCommand(
      registry,
      quotaMiddleware,
      permissions,
      shutdownSignal,
      searchLimiter,
      event => adminDb.logEvent(event),
      config.security?.urlPolicy
    );
    commands.set(search.data.name, search);
  }

  // Help command
  const help = new HelpCommand(() => commands.values());
  commands.set(help.data.name, help);

  return commands;
}
