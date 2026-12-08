import { createTimedAbortSignal } from '../runtime/abort-signals';
import { toLangfuseUsage } from '../telemetry/langfuse-usage';
import {
  assessProviderUsage,
  quotaOutputTokens,
  SEARCH_OUTPUT_TOKEN_LIMIT
} from '../providers/usage';
import { GuildMember, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { logger, RateLimiter, type AnalyticsEvent, type WebSearchResponse } from '@silo/core';
import type { ProviderRegistry } from '../providers/registry';
import type { QuotaMiddleware } from '../middleware/quota';
import type { PermissionManager } from '../permissions/manager';
import { createAgentGraphRuntimeConfig } from '../agent/config';
import { moderateCommandPrompt } from '../security/command-prompt-moderation';
import { evaluateSafetyDecision } from '../security/safety-decision';
import { screenExternalUrl, type UrlPolicyOptions } from '../services/url-context';
import { sanitizeAssistantOutput } from '../security/output-sanitizer';
import { withLangfuseSpan, withLangfuseGeneration } from '../telemetry/langfuse-client';

const REFUSAL_PREFIX = /^(?:sorry\b|i(?:'m| am) sorry\b|i (?:cannot|can't|couldn't|am unable)\b)/i;
const RELEASE_NOTES_LIMITATION =
  'Search found overview pages, but no direct release-notes page. Here are the available sources.';

// The sources section is the only part of a published answer that can create links.
// A provider Markdown link may refer to an approved structured citation by position.
function searchProse(content: string, sources: string[]): string {
  const reference = (destination: string) => {
    const canonical = URL.parse(destination)?.href;
    return canonical ? sources.indexOf(canonical) + 1 : 0;
  };
  return content
    .split('\n')
    .map(line => {
      const plain = line
        .normalize('NFKC')
        .replace(
          /!?\[([^[\]\n]{1,256})\]\(<?(https?:\/\/[^\s<>[\]]+)>?\)/gi,
          (_match, label: string, destination: string) => {
            const position = reference(destination);
            return position ? `${label} (source ${position})` : label;
          }
        )
        .replace(/<?(https?:\/\/[^\s<>[\]]+)>?/gi, (_match, destination: string) => {
          const exact = reference(destination);
          if (exact) return `(source ${exact})`;
          let target = destination.replace(/[.,;!?]+$/, '');
          const punctuated = reference(target);
          if (punctuated) return `(source ${punctuated})${destination.slice(target.length)}`;
          const surplus = (target.match(/\)/g)?.length ?? 0) - (target.match(/\(/g)?.length ?? 0);
          const trailing = target.match(/\)+$/)?.[0].length ?? 0;
          if (surplus > 0 && trailing) target = target.slice(0, -Math.min(surplus, trailing));
          const position = reference(target);
          return position ? `(source ${position})${destination.slice(target.length)}` : '';
        })
        // Keep initialisms readable without making an exception for dotted text.
        .replace(
          /(^|\s)((?:[A-Z]\.){2,})(?=\s|$)/g,
          (_match, space: string, initials: string) => space + initials.replaceAll('.', '')
        )
        // Unlinked citation numbers have no verified destination.
        .replace(/\s*\[\d{1,3}\](?=[.,!?]?(?:\s|$))/g, '')
        .replace(/[*_~`]/g, '')
        .trim();
      // Discard unresolved link syntax and unsolicited bare domains. Keep ordinary
      // dates, times and version numbers in otherwise publishable prose.
      if (
        /[[\]<>\\@]|\/\/|[\p{L}][\w+.-]*:[^\s]|[\p{L}\p{N}][.。｡][\p{L}]|\b(?:\d+\.){3}\d+\b|[\p{Cf}]/iu.test(
          plain
        )
      )
        return '';
      return plain;
    })
    .filter(Boolean)
    .join('\n');
}

export async function formatSearchAnswer(
  response: WebSearchResponse,
  query = '',
  maxCharacters = 2000,
  policy?: UrlPolicyOptions,
  signal?: AbortSignal
): Promise<string | null> {
  if (typeof response.content !== 'string' || !Array.isArray(response.citations)) return null;
  let answer = sanitizeAssistantOutput(response.content);
  if (!answer || REFUSAL_PREFIX.test(answer)) return null;
  const urls = new Set<string>();
  // Adapters request three results. Bound screening even for a malformed response.
  for (const citation of response.citations.slice(0, 12)) {
    signal?.throwIfAborted();
    if (typeof citation?.url !== 'string' || /[\\<>\p{Cc}\p{Cf}]/u.test(citation.url)) continue;
    const url = URL.parse(citation.url);
    if (
      !url ||
      url.protocol !== 'https:' ||
      (!url.hostname.includes('.') && !url.hostname.startsWith('[')) ||
      url.username ||
      url.password ||
      /%5c/i.test(url.pathname) ||
      url.href.length > 300 ||
      urls.has(url.href) ||
      sanitizeAssistantOutput(url.href) !== url.href
    )
      continue;
    const decision = await screenExternalUrl(url.href, {
      policy,
      signal,
      requireSafeBrowsingVerdict: true
    });
    signal?.throwIfAborted();
    if (!decision.allowed) continue;
    urls.add(url.href);
    if (urls.size === 3) break;
  }
  if (!urls.size) return null;
  answer = searchProse(answer, [...urls]) || 'Search returned these sources.';
  if (
    /\brelease[-\s]+notes?\b/i.test(query) &&
    [...urls].every(value => {
      const url = new URL(value);
      for (const key of [...url.searchParams.keys()]) {
        if (/^(?:utm_.+|trk)$/i.test(key)) url.searchParams.delete(key);
      }
      const path = url.pathname.replace(/\/+$/, '');
      return !url.search && !url.hash && (!path || /\/(?:blog|releases|release-notes)$/.test(path));
    })
  ) {
    answer = RELEASE_NOTES_LIMITATION;
  }
  const sources = `\n\nSources:\n${[...urls].map(url => `<${url}>`).join('\n')}`;
  const room = maxCharacters - sources.length;
  if (room < 2) return null;
  return `${answer.length > room ? answer.slice(0, room - 1) + '…' : answer}${sources}`;
}

function isTransient(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const detail = error as Error & { status?: number; refused?: boolean };
  if (detail.refused) return false;
  return (
    detail.status === 408 ||
    detail.status === 429 ||
    (typeof detail.status === 'number' && detail.status >= 500) ||
    ['TimeoutError', 'AbortError', 'APIConnectionError', 'APIConnectionTimeoutError'].includes(
      error.name
    )
  );
}

type SearchOutcome =
  'success' | 'no_evidence' | 'timed_out' | 'cancelled' | 'blocked' | 'unavailable' | 'failed';
const FAILURE_MESSAGES: Record<Exclude<SearchOutcome, 'success'>, string> = {
  no_evidence: 'I couldn’t find a supported answer. Try a more specific search.',
  timed_out: 'Search took too long. Please try again.',
  cancelled: 'Search was interrupted. Please try again shortly.',
  blocked: 'I can’t help with that search. Try a different topic.',
  unavailable: 'Search is temporarily unavailable. Please try again shortly.',
  failed: 'Search couldn’t finish. Please try again.'
};

export class SearchCommand {
  readonly data = new SlashCommandBuilder()
    .setName('search')
    .setDescription('Search the web for a sourced answer')
    .setDMPermission(false)
    .addStringOption(option =>
      option
        .setName('query')
        .setDescription('What to search for')
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(2000)
    );

  constructor(
    private registry: ProviderRegistry,
    private quota: QuotaMiddleware,
    private permissions: PermissionManager,
    private shutdownSignal?: AbortSignal,
    private readonly limiter = new RateLimiter(1),
    private readonly logUsage?: (event: Omit<AnalyticsEvent, 'id' | 'createdAt'>) => Promise<void>,
    private readonly urlPolicy?: UrlPolicyOptions
  ) {}

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ ephemeral: true });
    let outcome: SearchOutcome = 'unavailable';
    let attempts = 0;
    let deliveryAttempted = false;
    let searchCalls = 0;
    let searchCallsKnown = true;
    let usageKnown = true;
    let sourceLimitDisclosed = false;
    const startedAt = Date.now();
    const signal = createTimedAbortSignal(30_000, this.shutdownSignal);
    let cancellationReply: Promise<unknown> | undefined;
    const onAbort = () => {
      if (deliveryAttempted) return;
      outcome = this.shutdownSignal?.aborted ? 'cancelled' : 'timed_out';
      deliveryAttempted = true;
      cancellationReply = interaction.editReply(FAILURE_MESSAGES[outcome]).catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    await withLangfuseSpan(
      { name: 'command.search', metadata: { command: 'search' } },
      async span => {
        try {
          signal.throwIfAborted();
          const runtime = createAgentGraphRuntimeConfig();
          const primary =
            this.registry.getWebSearchProvider('openai') ||
            this.registry.getWebSearchProvider('xai');
          if (!runtime.searchEnabled || !primary || !this.urlPolicy?.safeBrowsingApiKey?.trim())
            return;
          const query = interaction.options.getString('query', true).trim();
          if (!query || query.length > 2000) {
            deliveryAttempted = true;
            await interaction.editReply('Enter a search query between 1 and 2,000 characters.');
            return;
          }
          if (
            !interaction.guildId ||
            !(interaction.member instanceof GuildMember) ||
            interaction.member.id !== interaction.user.id ||
            interaction.member.guild.id !== interaction.guildId
          )
            return;
          const limits = await this.permissions.getRateLimits(
            interaction.guildId,
            interaction.user.id,
            interaction.member
          );
          signal.throwIfAborted();
          if (
            !this.limiter.check(`${interaction.guildId}:${interaction.user.id}`, limits.search)
              .allowed
          ) {
            deliveryAttempted = true;
            await interaction.editReply('Search limit reached. Please try again in a minute.');
            return;
          }
          const fallback =
            runtime.searchFallbackProvider !== 'disabled'
              ? this.registry.getWebSearchProvider(runtime.searchFallbackProvider)
              : null;
          const providers = [
            primary,
            ...(fallback && fallback.name !== primary.name ? [fallback] : [])
          ];
          let processedQuery = query;
          let actualTokens = 0;
          const execution = await this.quota.executeReserved({
            operationKey: `discord:${interaction.id}:search`,
            guildId: interaction.guildId,
            userId: interaction.user.id,
            member: interaction.member,
            usageType: 'text_tokens',
            requestedAmount: SEARCH_OUTPUT_TOKEN_LIMIT * providers.length,
            signal,
            beforeAttempt: async () => {
              signal.throwIfAborted();
              const moderation = await moderateCommandPrompt({
                prompt: query,
                guildId: interaction.guildId,
                userId: interaction.user.id,
                command: 'search',
                phase: 'input',
                signal
              });
              signal.throwIfAborted();
              if (!moderation.allowed) {
                outcome = moderation.failed ? 'unavailable' : 'blocked';
                throw new Error('Search input rejected');
              }
              processedQuery = moderation.processedPrompt;
            },
            execute: async () => {
              const providerSignal = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
              for (const provider of providers) {
                providerSignal.throwIfAborted();
                attempts++;
                let attemptTokens = SEARCH_OUTPUT_TOKEN_LIMIT;
                try {
                  const response = await withLangfuseGeneration(
                    {
                      name: 'command.search.provider',
                      metadata: { provider: provider.name, attempt: attempts }
                    },
                    async generation => {
                      const result = await provider.searchWeb(processedQuery, {
                        maxResults: 3,
                        signal: AbortSignal.any([providerSignal, AbortSignal.timeout(20_000)])
                      });
                      const { usage, usageAnomaly = result.usageAnomaly } = assessProviderUsage(
                        result.usage,
                        {
                          provider: provider.name,
                          model: result.model,
                          maxOutputTokens: SEARCH_OUTPUT_TOKEN_LIMIT
                        }
                      );
                      void this.logUsage?.({
                        guildId: interaction.guildId!,
                        userId: interaction.user.id,
                        eventType: 'provider_usage',
                        command: 'search',
                        provider: provider.name,
                        model: result.model,
                        inputTokens: usage?.promptTokens,
                        outputTokens: usage?.completionTokens,
                        tokensUsed: usage?.totalTokens,
                        metadata: {
                          requestedModel: result.requestedModel,
                          ...(usageAnomaly && { usageAnomaly })
                        },
                        success: !result.refused && (result.searchCalls ?? 0) > 0
                      }).catch(() => logger.warn('Could not record search usage'));
                      generation?.update({
                        model: result.model,
                        usageDetails: toLangfuseUsage(usage),
                        output: {
                          contentCharacters: result.content.length,
                          citations: result.citations.length
                        },
                        metadata: {
                          provider: provider.name,
                          requestedModel: result.requestedModel,
                          attempt: attempts,
                          refused: result.refused ?? false,
                          searchCalls: result.searchCalls,
                          usageKnown: usage !== undefined,
                          usageAnomaly
                        }
                      });
                      return { ...result, usage, usageAnomaly };
                    }
                  );
                  providerSignal.throwIfAborted();
                  const tokens = quotaOutputTokens(response.usage);
                  if (tokens === undefined) usageKnown = false;
                  attemptTokens = Math.max(1, tokens ?? SEARCH_OUTPUT_TOKEN_LIMIT);
                  if (response.searchCalls === undefined) searchCallsKnown = false;
                  else searchCalls += response.searchCalls;
                  if (response.refused) {
                    outcome = 'blocked';
                    return null;
                  }
                  const content = await formatSearchAnswer(
                    response,
                    processedQuery,
                    2000,
                    this.urlPolicy,
                    signal
                  );
                  sourceLimitDisclosed = Boolean(content?.startsWith(RELEASE_NOTES_LIMITATION));
                  if (content) return content;
                  outcome = 'no_evidence';
                } catch (error) {
                  usageKnown = false;
                  searchCallsKnown = false;
                  if ((error as { refused?: boolean })?.refused) {
                    outcome = 'blocked';
                    return null;
                  }
                  if (signal.aborted || providerSignal.aborted || !isTransient(error)) throw error;
                  outcome =
                    error instanceof Error && /Timeout|Abort/.test(error.name)
                      ? 'timed_out'
                      : 'unavailable';
                } finally {
                  actualTokens += attemptTokens;
                }
              }
              return null;
            },
            getActualAmount: () => actualTokens
          });
          signal.throwIfAborted();
          if (!execution.allowed) {
            deliveryAttempted = true;
            await interaction.editReply(execution.reason);
            return;
          }
          if (!execution.value) return;
          signal.throwIfAborted();
          const safety = await evaluateSafetyDecision(execution.value, {
            stage: 'assistant_output',
            source: 'command:search',
            guildId: interaction.guildId,
            userId: interaction.user.id,
            failurePolicy: 'fail_closed',
            signal
          });
          signal.throwIfAborted();
          if (safety.failed || safety.action !== 'allow') {
            outcome = safety.failed ? 'unavailable' : 'blocked';
            return;
          }
          // Do not retry an uncertain Discord delivery: it may already be visible.
          deliveryAttempted = true;
          // Complete the deferred reply so the follow-up creates a separate public message.
          await interaction.editReply({ content: execution.value, allowedMentions: { parse: [] } });
          signal.throwIfAborted();
          await interaction.followUp({
            content: execution.value,
            ephemeral: false,
            allowedMentions: { parse: [] }
          });
          outcome = 'success';
          await interaction.deleteReply().catch(() => undefined);
        } catch (error) {
          if (signal.aborted) outcome = this.shutdownSignal?.aborted ? 'cancelled' : 'timed_out';
          else if (error instanceof Error && /Timeout|Abort/.test(error.name))
            outcome = 'timed_out';
          else if (outcome !== 'blocked' && outcome !== 'unavailable') outcome = 'failed';
          logger.warn('Search command ended without a verified delivery', {
            outcome,
            attempts,
            errorType: error instanceof Error ? error.name : typeof error
          });
        } finally {
          signal.removeEventListener('abort', onAbort);
          await cancellationReply;
          if (!deliveryAttempted) {
            await interaction
              .editReply(FAILURE_MESSAGES[outcome === 'success' ? 'failed' : outcome])
              .catch(() => undefined);
          }
          span?.update({
            metadata: {
              outcome,
              attempts,
              searchCalls,
              searchCallsKnown,
              usageKnown,
              sourceLimitDisclosed,
              elapsedMs: Date.now() - startedAt
            }
          });
        }
      }
    );
  }
}
