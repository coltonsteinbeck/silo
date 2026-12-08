import { AsyncLocalStorage } from 'node:async_hooks';
import { GuildMember, type BaseInteraction } from 'discord.js';
import type { QuotaMiddleware } from './quota';

export interface AuxiliaryQuota {
  middleware: QuotaMiddleware;
  guildId: string;
  userId: string;
  member: GuildMember;
  operationKey: string;
  signal?: AbortSignal;
}

export function interactionAuxiliaryQuota(
  interaction: BaseInteraction,
  middleware?: QuotaMiddleware
): AuxiliaryQuota | undefined {
  const { guildId, member, user } = interaction;
  if (
    !middleware ||
    !guildId ||
    !(member instanceof GuildMember) ||
    member.guild.id !== guildId ||
    member.id !== user.id
  )
    return;
  return {
    middleware,
    guildId,
    userId: user.id,
    member,
    operationKey: `discord:${interaction.id}`
  };
}

export async function runAuxiliaryText<T>(
  context: AuxiliaryQuota | undefined,
  purpose: 'sentiment' | 'embedding' | `guardrail:${number}`,
  requestedAmount: number,
  execute: () => Promise<T>,
  measuredUsage?: (value: T) => number
): Promise<T | undefined> {
  if (!context) return;
  const { middleware, operationKey, ...identity } = context;
  const result = await middleware.executeReserved({
    ...identity,
    operationKey: `${operationKey}:${purpose}`,
    usageType: 'text_tokens',
    requestedAmount,
    execute,
    getActualAmount: measuredUsage ?? (() => requestedAmount)
  });
  return result.allowed ? result.value : undefined;
}

// Nested graph and command safety checks belong to the same incoming Discord request.
const guardrailScope = new AsyncLocalStorage<{
  context: () => AuxiliaryQuota | undefined;
  sequence: number;
}>();

export function withGuardrailQuota<T>(context: () => AuxiliaryQuota | undefined, run: () => T): T {
  return guardrailScope.run({ context, sequence: 0 }, run);
}

export function hasGuardrailQuotaScope(): boolean {
  return !!guardrailScope.getStore();
}

export function guardrailQuotaSignal(): AbortSignal | undefined {
  return guardrailScope.getStore()?.context()?.signal;
}

export async function fetchGuardrailWithQuota(
  requestedAmount: number,
  fetchResponse: () => Promise<Response>
): Promise<Response> {
  const scope = guardrailScope.getStore();
  if (!scope) return fetchResponse();
  const result = await runAuxiliaryText(
    scope.context(),
    `guardrail:${++scope.sequence}`,
    requestedAmount,
    async () => {
      const response = await fetchResponse();
      const body = (await response
        .clone()
        .json()
        .catch(() => null)) as {
        usage?: { completion_tokens?: number; output_tokens?: number };
      } | null;
      const tokens = body?.usage?.completion_tokens ?? body?.usage?.output_tokens;
      return { response, tokens };
    },
    ({ tokens }) =>
      typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0
        ? tokens
        : requestedAmount
  );
  if (!result) throw new Error('Semantic safety quota unavailable');
  return result.response;
}
