import { performance } from 'node:perf_hooks';
import type { Config } from '@silo/core';
import { throwIfDispatchExpired } from '../runtime/abort-signals';
import { discordDenied } from '../services/assistant-delivery';
import { createLangfuseApiClient, withLangfuseSpan } from './langfuse-client';

type Stage = 'delivery' | 'persistence';
type Outcome = 'delivered' | 'written' | 'denied' | 'skipped' | 'failed' | 'unknown';
type Category = 'none' | 'permission' | 'cancelled' | 'rejected' | 'transport' | 'storage';
type Event = { stage: Stage; outcome: Outcome; category: Category; durationMs: number };
type Export = (event: Event, score?: 0 | 1) => Promise<void>;

export function replyExporter(config: Config, createClient = createLangfuseApiClient) {
  const settings = config.langfuse;
  const scores = settings.enabled && settings.deliveryScores ? createClient(config) : null;
  return (traceId: string | null): Export =>
    async (event, score) => {
      if (!settings.enabled || !traceId) return;
      await withLangfuseSpan(
        { name: 'discord.reply.' + event.stage, metadata: event },
        async () => {}
      );
      if (scores && score !== undefined) {
        await scores.scores.create([
          {
            traceId,
            name: 'discord-reply-delivered',
            value: score,
            dataType: 'BOOLEAN',
            environment: settings.environment
          }
        ]);
      }
    };
}

// Keep the side effect outside the exporter. Never pass the payload or the exception to it.
export async function observeReply<T>(
  stage: Stage,
  report: Export,
  operation: (() => Promise<T>) | null,
  signal?: AbortSignal
): Promise<T | undefined> {
  const start = performance.now();
  function record(outcome: Outcome, category: Category, score?: 0 | 1) {
    const durationMs = Math.round(performance.now() - start);
    void Promise.resolve()
      .then(() => report({ stage, outcome, category, durationMs }, score))
      .catch(() => {});
  }
  if (!operation) {
    record('denied', 'permission');
    return;
  }
  try {
    throwIfDispatchExpired(signal);
  } catch (error) {
    record('skipped', 'cancelled');
    throw error;
  }
  try {
    const result = await operation();
    if (stage === 'delivery') record('delivered', 'none', 1);
    else record('written', 'none');
    return result;
  } catch (error) {
    if (stage === 'persistence') record('failed', 'storage');
    else if (discordDenied(error)) record('denied', 'permission', 0);
    else if (error instanceof Error && error.name === 'AbortError') record('skipped', 'cancelled');
    else if (
      error instanceof Error &&
      'status' in error &&
      [400, 401, 403, 404, 413].includes(Number(error.status))
    )
      record('failed', 'rejected', 0);
    else record('unknown', 'transport');
    throw error;
  }
}
