import type { ImageAnalysisResponse, ImageProvider } from '@silo/core';
import type { AssembledConversationContext } from './conversation-context';
import { assessProviderUsage } from '../providers/usage';

export const VISION_PROVIDER_REQUIRED_MESSAGE =
  'I can’t analyze images right now. Please describe the image in text, or try again later.';
export const VISION_TOKEN_RESERVATION = 1000;
export const VISION_OUTPUT_TOKEN_LIMIT = 140;
// This is Silo's settlement safety ceiling for one image and its short grounding prompt.
const VISION_INPUT_TOKEN_LIMIT = 16_000;

export function assessVisionResult(
  result: ImageAnalysisResponse,
  provider: string
): ImageAnalysisResponse {
  return {
    ...result,
    ...assessProviderUsage(result.usage, {
      provider,
      maxInputTokens: VISION_INPUT_TOKEN_LIMIT,
      maxOutputTokens: VISION_OUTPUT_TOKEN_LIMIT
    })
  };
}

export function visionQuotaDebit({ usage }: ImageAnalysisResponse): number {
  return usage
    ? Math.max(1, usage.promptTokens + (usage.visibleCompletionTokens ?? usage.completionTokens))
    : VISION_TOKEN_RESERVATION;
}

export function buildVisionResponseInstruction(useVision: boolean): string {
  if (!useVision) {
    return '';
  }

  return '\n\nImage response rule: Use visual grounding silently and answer the latest user request directly in the configured persona. For an image-only turn, give a brief in-character reaction. Do not prepend an image description, list visual details, repeat the private grounding notes, or offer a caption menu. Describe the image only when the user explicitly asks for a description, identification, or visible text; provide those requested details as the answer.';
}

export interface VisionRoutingDecision {
  useVision: boolean;
  estimatedVisionTokens: number;
  errorMessage: string | null;
}

export interface VisionRoutingReplyTarget {
  reply(payload: {
    content: string;
    allowedMentions: { repliedUser: boolean; parse: [] };
  }): Promise<unknown>;
}

export function decideVisionRouting(
  context: AssembledConversationContext,
  visionProvider: ImageProvider | null
): VisionRoutingDecision {
  const visionTargetCount = context.visionTargets.length;

  if (visionTargetCount === 0) {
    return {
      useVision: false,
      estimatedVisionTokens: 0,
      errorMessage: null
    };
  }

  if (!visionProvider?.analyzeImage) {
    return {
      useVision: false,
      estimatedVisionTokens: 0,
      errorMessage: VISION_PROVIDER_REQUIRED_MESSAGE
    };
  }

  return {
    useVision: true,
    estimatedVisionTokens: visionTargetCount * VISION_TOKEN_RESERVATION,
    errorMessage: null
  };
}

export async function enforceVisionRoutingPrecheck(
  target: VisionRoutingReplyTarget,
  decision: VisionRoutingDecision
): Promise<boolean> {
  if (!decision.errorMessage) {
    return false;
  }

  await target.reply({
    content: decision.errorMessage,
    allowedMentions: { repliedUser: false, parse: [] }
  });

  return true;
}
