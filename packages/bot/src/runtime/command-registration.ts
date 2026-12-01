import { Routes, type REST } from 'discord.js';

export type CommandSyncMode = 'legacy' | 'none' | 'guild-only';

export function resolveCommandSyncMode(
  rawMode: string | undefined,
  appEnvironment: string,
  nodeEnvironment: string | undefined,
  expectedGuildId: string | undefined,
  deploymentEnvironment: string
): CommandSyncMode {
  if (rawMode === undefined || rawMode === '' || rawMode === 'legacy') return 'legacy';
  if (rawMode !== 'none' && rawMode !== 'guild-only') {
    throw new Error('Invalid Discord command sync mode');
  }
  if (
    appEnvironment !== 'development' ||
    nodeEnvironment !== 'development' ||
    deploymentEnvironment !== 'development' ||
    !expectedGuildId
  ) {
    throw new Error('Scoped Discord command sync requires an explicit development guild');
  }
  return rawMode;
}

export function assertScopedCommandTarget(
  mode: CommandSyncMode,
  configuredApplicationId: string,
  readyApplicationId: string,
  joinedGuildIds: readonly string[],
  expectedGuildId: string | undefined
): void {
  if (configuredApplicationId !== readyApplicationId) {
    throw new Error('Discord application identity mismatch');
  }
  if (
    mode !== 'legacy' &&
    (!expectedGuildId || joinedGuildIds.length !== 1 || joinedGuildIds[0] !== expectedGuildId)
  ) {
    throw new Error('Scoped Discord command sync target mismatch');
  }
}

export function acceptsScopedGuildEvent(
  mode: CommandSyncMode,
  eventGuildId: string | null | undefined,
  expectedGuildId: string | undefined
): boolean {
  return mode === 'legacy' || (Boolean(expectedGuildId) && eventGuildId === expectedGuildId);
}

export function admitsScopedDiscordIngress(
  mode: CommandSyncMode,
  eventGuildId: string | null | undefined,
  expectedGuildId: string | undefined
): boolean {
  // The startup-only mode has neither an ingress worker nor a quota journal.
  return mode !== 'none' && acceptsScopedGuildEvent(mode, eventGuildId, expectedGuildId);
}

export async function syncApplicationCommands(options: {
  mode: CommandSyncMode;
  applicationId: string;
  expectedGuildId: string | undefined;
  joinedGuildIds: readonly string[];
  legacyGuildOnly: boolean;
  commandData: unknown[];
  rest: Pick<REST, 'put'> | undefined;
  signal?: AbortSignal;
}): Promise<void> {
  const {
    mode,
    applicationId,
    expectedGuildId,
    joinedGuildIds,
    legacyGuildOnly,
    commandData,
    rest,
    signal
  } = options;
  assertScopedCommandTarget(mode, applicationId, applicationId, joinedGuildIds, expectedGuildId);
  if (mode === 'none') return;
  if (!rest) throw new Error('Discord REST transport is required for command registration');
  const put = (route: Parameters<REST['put']>[0], body: unknown) => {
    signal?.throwIfAborted();
    return rest.put(route, signal ? { body, signal } : { body });
  };
  if (mode === 'guild-only') {
    await put(Routes.applicationGuildCommands(applicationId, expectedGuildId!), commandData);
    return;
  }

  if (legacyGuildOnly && expectedGuildId) {
    await put(Routes.applicationGuildCommands(applicationId, expectedGuildId), commandData);
    await put(Routes.applicationCommands(applicationId), []);
    await Promise.all(
      joinedGuildIds
        .filter(guildId => guildId !== expectedGuildId)
        .map(guildId => put(Routes.applicationGuildCommands(applicationId, guildId), []))
    );
    return;
  }

  await put(Routes.applicationCommands(applicationId), commandData);
  await Promise.all(
    joinedGuildIds.map(guildId => put(Routes.applicationGuildCommands(applicationId, guildId), []))
  );
}
