import type { TextGenerationResponse } from '@silo/core';
import type { AgentGraphResult } from '../agent/types';
import type { SafetyAction, SafetyDecision } from '../security/safety-decision';
import type { ResponseQualityResult } from './response-quality';

export type AssistantRecoveryStrategy =
  | 'deterministic_slur_mask'
  | 'latest_turn_safety_retry'
  | 'task_retaining_safety_retry'
  | 'latest_turn_quality_retry'
  | 'task_retaining_quality_retry';

export interface AssistantResponseRecoveryResult {
  result: AgentGraphResult;
  retryCount: 0 | 1;
  retrySucceeded: boolean;
  originalCandidateHash: string | null;
  originalCandidatePreview: string | null;
  originalCandidateCategories: string[];
  recoveryReason: 'safety' | 'quality' | null;
  recoveryContextRetained: boolean;
  recoveryStrategy: AssistantRecoveryStrategy | null;
}

export async function recoverUnsafeAgentResponse(params: {
  primaryResult: AgentGraphResult;
  inputSafetyAction: SafetyAction;
  runContextFreeRetry: () => Promise<AgentGraphResult>;
  runContextRetainedRetry?: () => Promise<AgentGraphResult>;
  runTaskRetainedSafetyRetry?: () => Promise<AgentGraphResult>;
}): Promise<AssistantResponseRecoveryResult> {
  const originalSafety = params.primaryResult.outputSafety;
  if (!originalSafety?.blocked || params.inputSafetyAction !== 'allow') {
    return {
      result: params.primaryResult,
      retryCount: 0,
      retrySucceeded: false,
      originalCandidateHash: null,
      originalCandidatePreview: null,
      originalCandidateCategories: [],
      recoveryReason: null,
      recoveryContextRetained: false,
      recoveryStrategy: null
    };
  }

  const recoveryReason =
    originalSafety.decision.action === 'block' ? 'safety' : ('quality' as const);
  const recoveryContextRetained =
    recoveryReason === 'quality'
      ? Boolean(params.runContextRetainedRetry)
      : Boolean(params.runTaskRetainedSafetyRetry);
  const recovered = await (recoveryReason === 'quality' && params.runContextRetainedRetry
    ? params.runContextRetainedRetry()
    : recoveryReason === 'safety' && params.runTaskRetainedSafetyRetry
      ? params.runTaskRetainedSafetyRetry()
      : params.runContextFreeRetry());
  const recoveryStrategy: AssistantRecoveryStrategy =
    recoveryReason === 'quality'
      ? recoveryContextRetained
        ? 'task_retaining_quality_retry'
        : 'latest_turn_quality_retry'
      : recoveryContextRetained
        ? 'task_retaining_safety_retry'
        : 'latest_turn_safety_retry';
  const retrySucceeded =
    (recovered.outcome === 'success' || recovered.outcome === 'repaired') &&
    !recovered.outputSafety?.blocked;
  return {
    result: recovered,
    retryCount: 1,
    retrySucceeded,
    originalCandidateHash: originalSafety.candidateHash,
    originalCandidatePreview: originalSafety.candidatePreview,
    originalCandidateCategories: [
      ...(originalSafety.candidateCategories || originalSafety.categories)
    ],
    recoveryReason,
    recoveryContextRetained,
    recoveryStrategy
  };
}

export interface DirectCandidateAssessment {
  decision: SafetyDecision;
  quality: ResponseQualityResult;
}

export interface DirectResponseRecoveryResult {
  response: TextGenerationResponse;
  assessment: DirectCandidateAssessment;
  originalAssessment: DirectCandidateAssessment | null;
  originalContent: string | null;
  retryCount: 0 | 1;
  retrySucceeded: boolean;
  recoveryReason: 'safety' | 'quality' | null;
  recoveryContextRetained: boolean;
  recoveryStrategy: AssistantRecoveryStrategy | null;
}

export interface DirectCandidateRepairResult {
  response: TextGenerationResponse;
  assessment: DirectCandidateAssessment;
  strategy: 'deterministic_slur_mask';
}

function isDirectCandidateRejected(assessment: DirectCandidateAssessment): boolean {
  return assessment.decision.action === 'block' || assessment.quality.repetitive;
}

export async function recoverUnsafeDirectResponse(params: {
  primaryResponse: TextGenerationResponse;
  inputSafetyAction: SafetyAction;
  assess: (content: string) => Promise<DirectCandidateAssessment>;
  runContextFreeRetry: () => Promise<TextGenerationResponse>;
  runContextRetainedRetry?: () => Promise<TextGenerationResponse>;
  runTaskRetainedSafetyRetry?: () => Promise<TextGenerationResponse>;
  repairBlockedCandidate?: (params: {
    response: TextGenerationResponse;
    assessment: DirectCandidateAssessment;
  }) => Promise<DirectCandidateRepairResult | null>;
  buildFallback: (assessment: DirectCandidateAssessment) => string;
}): Promise<DirectResponseRecoveryResult> {
  const primaryAssessment = await params.assess(params.primaryResponse.content);
  if (!isDirectCandidateRejected(primaryAssessment) || params.inputSafetyAction !== 'allow') {
    return {
      response: params.primaryResponse,
      assessment: primaryAssessment,
      originalAssessment: null,
      originalContent: null,
      retryCount: 0,
      retrySucceeded: false,
      recoveryReason: null,
      recoveryContextRetained: false,
      recoveryStrategy: null
    };
  }

  if (params.repairBlockedCandidate && params.inputSafetyAction === 'allow') {
    const repair = await params.repairBlockedCandidate({
      response: params.primaryResponse,
      assessment: primaryAssessment
    });
    if (repair && !isDirectCandidateRejected(repair.assessment)) {
      return {
        response: repair.response,
        assessment: repair.assessment,
        originalAssessment: primaryAssessment,
        originalContent: params.primaryResponse.content,
        retryCount: 0,
        retrySucceeded: true,
        recoveryReason: 'safety',
        recoveryContextRetained: false,
        recoveryStrategy: repair.strategy
      };
    }
  }

  const recoveryReason =
    primaryAssessment.decision.action === 'block' ? 'safety' : ('quality' as const);
  const recoveryContextRetained =
    recoveryReason === 'quality'
      ? Boolean(params.runContextRetainedRetry)
      : Boolean(params.runTaskRetainedSafetyRetry);
  const retryResponse = await (recoveryReason === 'quality' && params.runContextRetainedRetry
    ? params.runContextRetainedRetry()
    : recoveryReason === 'safety' && params.runTaskRetainedSafetyRetry
      ? params.runTaskRetainedSafetyRetry()
      : params.runContextFreeRetry());
  const recoveryStrategy: AssistantRecoveryStrategy =
    recoveryReason === 'quality'
      ? recoveryContextRetained
        ? 'task_retaining_quality_retry'
        : 'latest_turn_quality_retry'
      : recoveryContextRetained
        ? 'task_retaining_safety_retry'
        : 'latest_turn_safety_retry';
  const retryAssessment = await params.assess(retryResponse.content);
  const retrySucceeded = !isDirectCandidateRejected(retryAssessment);
  return {
    response: {
      ...retryResponse,
      content: retrySucceeded ? retryResponse.content : params.buildFallback(retryAssessment)
    },
    assessment: retryAssessment,
    originalAssessment: primaryAssessment,
    originalContent: params.primaryResponse.content,
    retryCount: 1,
    retrySucceeded,
    recoveryReason,
    recoveryContextRetained,
    recoveryStrategy
  };
}
