import { logger, type ProviderTokenUsage, type ProviderUsageReport } from '@silo/core';

export const SEARCH_OUTPUT_TOKEN_LIMIT = 1200;
const MAX_STORABLE_TOKEN_COUNT = 2_147_483_647;
const requiredCounters = ['promptTokens', 'completionTokens', 'totalTokens'] as const;
const optionalCounters = ['reasoningTokens', 'cacheCreationTokens', 'cacheReadTokens'] as const;

export function assessProviderUsage(
  usage: Partial<ProviderTokenUsage> | undefined,
  {
    provider,
    model,
    maxOutputTokens
  }: { provider: string; model?: string; maxOutputTokens?: number }
): ProviderUsageReport {
  if (usage == null) return { usage: undefined };

  const isTokenCount = (value: unknown): value is number =>
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_STORABLE_TOKEN_COUNT;
  const { promptTokens, completionTokens, totalTokens } = usage;
  const valid =
    isTokenCount(promptTokens) &&
    isTokenCount(completionTokens) &&
    isTokenCount(totalTokens) &&
    totalTokens >= promptTokens &&
    totalTokens >= completionTokens &&
    optionalCounters.every(key => usage[key] === undefined || isTokenCount(usage[key]));
  if (valid && (maxOutputTokens === undefined || completionTokens <= maxOutputTokens)) {
    return { usage: { ...usage, promptTokens, completionTokens, totalTokens } };
  }

  const reportedUsage: NonNullable<ProviderUsageReport['usageAnomaly']>['reportedUsage'] = {};
  for (const key of [...requiredCounters, ...optionalCounters]) {
    const value = usage[key];
    if (value !== undefined) {
      reportedUsage[key] =
        typeof value === 'number'
          ? Number.isFinite(value)
            ? value
            : String(value)
          : value === null
            ? 'null'
            : `invalid ${typeof value}`;
    }
  }
  const reason = valid ? 'output_limit_exceeded' : 'invalid_counters';
  const usageAnomaly = { reason, maxOutputTokens, reportedUsage } as const;
  logger.warn('Provider reported invalid token usage', {
    event: 'provider_usage_anomaly',
    provider,
    model,
    ...usageAnomaly
  });
  return { usage: undefined, usageAnomaly };
}
