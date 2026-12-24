import { interactionAuxiliaryQuota, runAuxiliaryText } from '../../middleware/auxiliary-quota';
import type { QuotaMiddleware } from '../../middleware/quota';
import { ChatInputCommandInteraction, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { Command } from '../types';
import { DatabaseAdapter, UserMemory, logger } from '@silo/core';
import { ProviderRegistry } from '../../providers/registry';
import { checkMemoryInput, memoryChecks } from './input';
import { sentimentClassifier, shouldApplySentiment } from '../../security/sentiment-classifier';
import { summarizeTextForTrace, withLangfuseSpan } from '../../telemetry/langfuse-client';
import { buildLangfuseTraceMetadata } from '../../telemetry/langfuse-metadata';

const USER_CONTEXT_TRUST: Record<UserMemory['contextType'], number> = {
  conversation: 0.58,
  preference: 0.82,
  summary: 0.68,
  temporary: 0.45,
  mood: 0.78
};

function resolveUserConflictKey(
  contextType: UserMemory['contextType'],
  entities: string[]
): string | null {
  if (entities.length > 0 && entities[0]) {
    return entities[0];
  }

  if (contextType === 'preference' || contextType === 'mood') {
    return `user_${contextType}`;
  }

  return null;
}

export const userMemorySetInternals = {
  ...memoryChecks,
  USER_CONTEXT_TRUST,
  resolveUserConflictKey
};

export class UserMemorySetCommand implements Command {
  data = new SlashCommandBuilder()
    .setName('user-memory-set')
    .setDescription('Store a new memory for yourself')
    .addStringOption(option =>
      option
        .setName('content')
        .setMaxLength(4096)
        .setDescription('The memory content to store')
        .setRequired(true)
    )
    .addStringOption(option =>
      option
        .setName('type')
        .setDescription('Memory type')
        .setRequired(true)
        .addChoices(
          { name: 'Conversation', value: 'conversation' },
          { name: 'Preference', value: 'preference' },
          { name: 'Summary', value: 'summary' },
          { name: 'Temporary', value: 'temporary' },
          { name: 'Mood', value: 'mood' }
        )
    )
    .addIntegerOption(
      option =>
        option
          .setName('expires-in-hours')
          .setDescription('Hours until memory expires (optional)')
          .setRequired(false)
          .setMinValue(1)
          .setMaxValue(8760) // 1 year
    );

  constructor(
    private db: DatabaseAdapter,
    private registry?: ProviderRegistry,
    private quota?: QuotaMiddleware
  ) {}

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const content = interaction.options.getString('content', true);
    const contextType = interaction.options.getString('type', true) as UserMemory['contextType'];
    const expiresInHours = interaction.options.getInteger('expires-in-hours');
    const traceMetadata = buildLangfuseTraceMetadata({
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      interactionId: interaction.id,
      messageType: 'slash-command',
      commandName: 'user-memory-set'
    });

    const guardrailDecision = await checkMemoryInput('user', userMemorySetInternals, {
      content,
      contextType,
      expiresInHours,
      traceMetadata
    });

    if (!guardrailDecision.allowed) {
      await interaction.editReply(guardrailDecision.reply);
      return;
    }

    let expiresAt: Date | undefined;
    if (expiresInHours) {
      expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000);
    }

    const entities = userMemorySetInternals.extractLoreEntities(content);
    const quota = interactionAuxiliaryQuota(interaction, this.quota);
    const sentiment = await sentimentClassifier.classifyPrompt(content, quota);
    const sentimentMetadata =
      sentiment && shouldApplySentiment(sentiment)
        ? {
            sentimentLabel: sentiment.label,
            sentimentScore: sentiment.score,
            sentimentConfidence: sentiment.confidence,
            toneFlags: {
              urgency: sentiment.urgency,
              frustration: sentiment.frustration,
              confusion: sentiment.confusion
            }
          }
        : {};
    const metadata = {
      entities,
      source: 'user_command',
      sourcePriority: 62,
      trustScore: userMemorySetInternals.USER_CONTEXT_TRUST[contextType],
      conflictKey: userMemorySetInternals.resolveUserConflictKey(contextType, entities),
      ...sentimentMetadata
    };

    // Generate embedding for semantic search if RAG is enabled
    const embedding = await withLangfuseSpan(
      {
        name: 'user-memory-set.embedding-generation',
        input: {
          scope: 'user',
          contextType,
          contentPreview: summarizeTextForTrace(content)
        },
        metadata: {
          ...traceMetadata,
          memoryScope: 'user'
        }
      },
      async observation => {
        if (!this.registry) {
          observation?.update({
            output: {
              generated: false,
              reason: 'provider_registry_unavailable'
            }
          });
          return undefined;
        }

        try {
          const embeddingProvider = this.registry.getEmbeddingProvider();
          const embeddings = await runAuxiliaryText(
            quota,
            'embedding',
            Math.max(1, Math.ceil(Buffer.byteLength(content) / 4)),
            () => embeddingProvider.generateEmbeddings([content])
          );
          const generatedEmbedding =
            embeddings && embeddings.length > 0 && embeddings[0] ? embeddings[0] : undefined;

          observation?.update({
            output: {
              generated: Boolean(generatedEmbedding),
              vectorLength: generatedEmbedding?.length ?? 0
            }
          });

          return generatedEmbedding;
        } catch (error) {
          observation?.update({
            level: 'WARNING',
            statusMessage: error instanceof Error ? error.message : 'Unknown error',
            output: {
              generated: false,
              reason: 'embedding_generation_failed'
            }
          });
          // RAG not enabled or embedding failed - continue without embedding
          logger.debug('Embedding generation skipped for memory:', error);
          return undefined;
        }
      }
    );

    const memory = await this.db.storeUserMemory(
      {
        userId: interaction.user.id,
        memoryContent: content,
        contextType,
        metadata,
        expiresAt
      },
      embedding
    );

    logger.info(
      `Memory created: scope=user, id=${memory.id}, actor=${interaction.user.id}, type=${contextType}, entities=${metadata.entities.length}, embedding=${embedding ? 'yes' : 'no'}`
    );

    const expiresText = memory.expiresAt
      ? ` (expires <t:${Math.floor(memory.expiresAt.getTime() / 1000)}:R>)`
      : '';
    const ragStatus = embedding ? ' 🔍' : '';

    await interaction.editReply(
      `User memory stored successfully!${ragStatus}\n**Type:** ${contextType}\n**ID:** \`${memory.id}\`${expiresText}`
    );
  }
}
