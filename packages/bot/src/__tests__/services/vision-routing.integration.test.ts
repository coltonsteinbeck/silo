import { describe, test, expect } from 'bun:test';
import type { ImageProvider } from '@silo/core';
import { assembleConversationContext } from '../../services/conversation-context';
import {
  assessVisionResult,
  buildVisionResponseInstruction,
  decideVisionRouting,
  enforceVisionRoutingPrecheck,
  VISION_PROVIDER_REQUIRED_MESSAGE,
  visionQuotaDebit
} from '../../services/vision-routing';

function createVisionProvider(): ImageProvider {
  return {
    name: 'mock-vision',
    isConfigured: () => true,
    generateImage: async () => ({ url: 'https://img.test/generated.png' }),
    analyzeImage: async () => ({ content: 'summary' })
  };
}

describe('vision routing integration seam', () => {
  test('charges measured input above the reservation and only bounded output', () => {
    const measured = assessVisionResult(
      {
        content: 'summary',
        usage: {
          promptTokens: 1450,
          completionTokens: 50,
          totalTokens: 1500
        }
      },
      'openai'
    );
    expect(visionQuotaDebit(measured)).toBe(1500);
    const legacy = assessVisionResult(
      {
        content: 'summary',
        usage: {
          promptTokens: 1450,
          completionTokens: 250,
          visibleCompletionTokens: 50,
          reasoningTokens: 200,
          totalTokens: 1700
        }
      },
      'xai'
    );
    expect(legacy.usage?.totalTokens).toBe(1700);
    expect(visionQuotaDebit(legacy)).toBe(1500);
  });

  test.each([
    [2_000_000_000, 25, 'input_limit_exceeded'],
    [1450, 141, 'output_limit_exceeded']
  ] as const)(
    'retains invalid vision measurement %d/%d without settling it',
    (promptTokens, completionTokens, reason) => {
      const usage = {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens
      };
      const result = assessVisionResult({ content: 'summary', usage }, 'openai');
      expect(result.usage).toBeUndefined();
      expect(result.usageAnomaly).toMatchObject({ reason, reportedUsage: usage });
      expect(visionQuotaDebit(result)).toBe(1000);
    }
  );
  test('does not require vision provider for reply-history images by default', () => {
    const context = assembleConversationContext({
      processedContent: 'what is he talking about?',
      currentImageUrls: [],
      replyContext: {
        chain: [
          {
            messageId: 'm_ref',
            userId: 'u_ref',
            userName: 'Example User',
            content: 'a previous message with image',
            imageUrls: ['https://img.test/reply.png']
          }
        ],
        directReplyMessageId: 'm_ref',
        directReplyUserId: 'u_ref',
        textContext: '[Reply level 1 | user u_ref]\na previous message with image'
      },
      maxVisionTargets: 2
    });

    const decision = decideVisionRouting(context, null);

    expect(decision.useVision).toBe(false);
    expect(decision.estimatedVisionTokens).toBe(0);
    expect(decision.errorMessage).toBeNull();
    expect(buildVisionResponseInstruction(decision.useVision)).toBe('');
  });

  test('precheck sends handler reply payload for missing vision provider', async () => {
    const replies: Array<{
      content: string;
      allowedMentions: { repliedUser: boolean; parse: [] };
    }> = [];
    const target = {
      reply: async (payload: {
        content: string;
        allowedMentions: { repliedUser: boolean; parse: [] };
      }) => {
        replies.push(payload);
      }
    };

    const blocked = await enforceVisionRoutingPrecheck(target, {
      useVision: false,
      estimatedVisionTokens: 0,
      errorMessage: VISION_PROVIDER_REQUIRED_MESSAGE
    });

    expect(blocked).toBe(true);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toEqual({
      content: VISION_PROVIDER_REQUIRED_MESSAGE,
      allowedMentions: { repliedUser: false, parse: [] }
    });
  });

  test('uses vision and estimates quota when a vision provider is available', () => {
    const context = assembleConversationContext({
      processedContent: 'describe this',
      currentImageUrls: ['https://img.test/current.png'],
      replyContext: {
        chain: [],
        directReplyMessageId: null,
        directReplyUserId: null,
        textContext: ''
      },
      maxVisionTargets: 2
    });

    const decision = decideVisionRouting(context, createVisionProvider());

    expect(decision.useVision).toBe(true);
    expect(decision.estimatedVisionTokens).toBe(1000);
    expect(decision.errorMessage).toBeNull();
    const instruction = buildVisionResponseInstruction(decision.useVision);
    expect(instruction).toContain('Use visual grounding silently');
    expect(instruction).toContain('configured persona');
    expect(instruction).toContain('For an image-only turn');
    expect(instruction).toContain('give a brief in-character reaction');
    expect(instruction).toContain('Do not prepend an image description');
    expect(instruction).toContain('list visual details');
    expect(instruction).toContain(
      'explicitly asks for a description, identification, or visible text'
    );
  });
});
