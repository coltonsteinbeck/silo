import { logger, type ProviderTokenUsage, type ProviderUsageReport } from '@silo/core';

export const SEARCH_OUTPUT_TOKEN_LIMIT = 1200;
const MAX_STORABLE_TOKEN_COUNT = 2_147_483_647;
const requiredCounters = ['promptTokens', 'completionTokens', 'totalTokens'] as const;
const optionalCounters = [
  'visibleCompletionTokens',
  'reasoningTokens',
  'cacheCreationTokens',
  'cacheReadTokens'
] as const;

export function quotaOutputTokens(usage: ProviderTokenUsage | undefined): number | undefined {
  return usage?.visibleCompletionTokens ?? usage?.completionTokens;
}

export function assessProviderUsage(
  usage: Partial<ProviderTokenUsage> | undefined,
  {
    provider,
    model,
    maxInputTokens,
    maxOutputTokens
  }: { provider: string; model?: string; maxInputTokens?: number; maxOutputTokens?: number }
): ProviderUsageReport {
  if (usage == null) return { usage: undefined };

  const isTokenCount = (value: unknown): value is number =>
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_STORABLE_TOKEN_COUNT;
  const {
    promptTokens,
    completionTokens,
    totalTokens,
    visibleCompletionTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheCreationTokens
  } = usage;
  // Both adapters normalize reasoning and cache details as subsets of their aggregates.
  const hasInclusiveProviderCounters = provider === 'openai' || provider === 'xai';
  const valid =
    isTokenCount(promptTokens) &&
    isTokenCount(completionTokens) &&
    isTokenCount(totalTokens) &&
    // OpenAI reports the sum. Other providers may include additional tokens in their total.
    (provider === 'openai'
      ? totalTokens === promptTokens + completionTokens
      : totalTokens >= promptTokens + completionTokens) &&
    optionalCounters.every(key => usage[key] === undefined || isTokenCount(usage[key])) &&
    (visibleCompletionTokens === undefined || visibleCompletionTokens <= completionTokens) &&
    (!hasInclusiveProviderCounters ||
      ((reasoningTokens ?? 0) <= completionTokens &&
        (cacheReadTokens ?? 0) <= promptTokens &&
        (cacheCreationTokens ?? 0) <= promptTokens));
  const maxInputExceeded = maxInputTokens !== undefined && valid && promptTokens > maxInputTokens;
  if (
    valid &&
    !maxInputExceeded &&
    (maxOutputTokens === undefined ||
      (visibleCompletionTokens ?? completionTokens) <= maxOutputTokens)
  ) {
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
  const reason = !valid
    ? 'invalid_counters'
    : maxInputExceeded
      ? 'input_limit_exceeded'
      : 'output_limit_exceeded';
  const usageAnomaly = {
    reason,
    ...(maxInputTokens !== undefined && { maxInputTokens }),
    maxOutputTokens,
    reportedUsage
  } as const;
  logger.warn('Provider reported invalid token usage', {
    event: 'provider_usage_anomaly',
    provider,
    model,
    ...usageAnomaly
  });
  return { usage: undefined, usageAnomaly };
}
