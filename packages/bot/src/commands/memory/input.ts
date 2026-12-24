import {
  detectDeterministicIllicitContent,
  hasUnsafeSexualContext,
  hasPromptInjectionPattern
} from '../../security/content-sanitizer';
import {
  summarizeTextForTrace,
  withLangfuseGuardrail,
  type TraceMetadata
} from '../../telemetry/langfuse-client';

function extractLoreEntities(content: string): string[] {
  const matches = content.match(/\b[A-Z][A-Za-z0-9_-]{2,}\b/g) || [];
  return [...new Set(matches.map(entity => entity.toLowerCase()))].slice(0, 12);
}

export const memoryChecks = {
  hasPromptInjectionPattern,
  detectDeterministicIllicitContent,
  hasUnsafeSexualContext,
  extractLoreEntities
};

export function checkMemoryInput(
  scope: 'user' | 'server',
  checks: typeof memoryChecks,
  {
    content,
    contextType,
    expiresInHours,
    traceMetadata
  }: {
    content: string;
    contextType: string;
    expiresInHours: number | null;
    traceMetadata: TraceMetadata;
  }
) {
  return withLangfuseGuardrail(
    {
      name: `${scope}-memory-set.input-guardrail`,
      input: {
        scope,
        contextType,
        expiresInHours: expiresInHours ?? undefined,
        contentPreview: summarizeTextForTrace(content)
      },
      metadata: { ...traceMetadata, memoryScope: scope }
    },
    async guardrail => {
      const reject = (reason: string, reply: string, categories?: string[]) => {
        guardrail?.update({
          output: { allowed: false, action: 'blocked', reason, ...(categories && { categories }) }
        });
        return { allowed: false, reply };
      };
      if (checks.hasPromptInjectionPattern(content)) {
        return reject(
          'prompt_injection',
          'Memory looks like instruction override text. Please store factual context instead of control instructions.'
        );
      }
      const violations = checks.detectDeterministicIllicitContent(content);
      if (violations.length) {
        return reject(
          'deterministic_illicit_content',
          'Memory was rejected by safety policy. Please remove unsafe content and try again.',
          violations
        );
      }
      if (checks.hasUnsafeSexualContext(content)) {
        return reject(
          'unsafe_sexual_content',
          'Memory was rejected by safety policy. Please remove unsafe sexual content and try again.'
        );
      }
      guardrail?.update({ output: { allowed: true, action: 'allowed' } });
      return { allowed: true, reply: '' };
    }
  );
}
