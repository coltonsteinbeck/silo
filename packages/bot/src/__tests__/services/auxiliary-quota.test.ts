import { AssistantAdmission } from '../../middleware/assistant-admission';
import { expect, mock, test } from 'bun:test';
import type { AuxiliaryQuota } from '../../middleware/auxiliary-quota';
import {
  runAuxiliaryText,
  withGuardrailQuota,
  fetchGuardrailWithQuota
} from '../../middleware/auxiliary-quota';

test.each(['embedding', 'sentiment'] as const)(
  'denied %s admission never starts the provider',
  async purpose => {
    const execute = mock(async () => 'unused');
    const executeReserved = mock(async () => ({ allowed: false }));
    const context = {
      operationKey: 'message:fixture',
      middleware: { executeReserved }
    } as unknown as AuxiliaryQuota;
    expect(await runAuxiliaryText(context, purpose, 8, execute)).toBeUndefined();
    expect(await runAuxiliaryText(undefined, purpose, 8, execute)).toBeUndefined();
    expect(executeReserved).toHaveBeenCalledWith(
      expect.objectContaining({
        usageType: 'text_tokens',
        requestedAmount: 8,
        operationKey: 'message:fixture:' + purpose
      })
    );
    expect(execute).not.toHaveBeenCalled();
  }
);

test('settles admitted auxiliary generation using measured completion usage', async () => {
  let settled = -1;
  const executeReserved = async (request: any) => {
    const value = await request.execute();
    settled = request.getActualAmount(value);
    return { allowed: true, value };
  };
  const context = {
    operationKey: 'message:fixture',
    middleware: { executeReserved }
  } as unknown as AuxiliaryQuota;
  expect(
    await runAuxiliaryText(
      context,
      'sentiment',
      128,
      async () => ({ usage: 12 }),
      result => result.usage
    )
  ).toEqual({ usage: 12 });
  expect(settled).toBe(12);
});

test('request-bound semantic safety requests fail closed on denial and charge each admitted call once', async () => {
  const fetch = mock(async () => Response.json({ usage: { completion_tokens: 4 } }));
  const keys: string[] = [];
  const amounts: number[] = [];
  const context = {
    operationKey: 'message:fixture',
    middleware: {
      executeReserved: async (request: any) => {
        keys.push(request.operationKey);
        const value = await request.execute();
        amounts.push(request.getActualAmount(value));
        return { allowed: true, value };
      }
    }
  } as unknown as AuxiliaryQuota;
  await expect(
    withGuardrailQuota(
      () => undefined,
      () => fetchGuardrailWithQuota(50, fetch)
    )
  ).rejects.toThrow('Semantic safety quota');
  await withGuardrailQuota(
    () => ({
      ...context,
      middleware: { executeReserved: async () => ({ allowed: false }) } as any
    }),
    async () => {
      await expect(fetchGuardrailWithQuota(50, fetch)).rejects.toThrow('Semantic safety quota');
    }
  );
  expect(fetch).not.toHaveBeenCalled();
  await withGuardrailQuota(
    () => context,
    async () => {
      await Promise.all([fetchGuardrailWithQuota(50, fetch), fetchGuardrailWithQuota(50, fetch)]);
    }
  );
  expect(keys).toEqual(['message:fixture:guardrail:1', 'message:fixture:guardrail:2']);
  expect(amounts).toEqual([4, 4]);
});

test('assistant ingress enforces user and shared guild budgets before downstream work', () => {
  const admission = new AssistantAdmission(1, 2);
  expect(admission.allowMessage('alice', 'guild')).toBe(true);
  expect(admission.allowMessage('alice', 'guild')).toBe(false);
  expect(admission.allowCommand('user-memory-set', 'guild')).toBe(true);
  expect(admission.allowMessage('bob', 'guild')).toBe(false);
  expect(admission.allowCommand('digest', 'guild')).toBe(false);
  expect(admission.allowCommand('community-memory', 'guild')).toBe(true);
  expect(admission.allowMessage('carol', 'another guild')).toBe(true);
});
