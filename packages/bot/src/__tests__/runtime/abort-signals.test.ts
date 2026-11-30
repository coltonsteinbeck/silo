import { describe, expect, test } from 'bun:test';
import {
  combineAbortSignals,
  createTimedAbortSignal,
  throwIfDispatchExpired
} from '../../runtime/abort-signals';

describe('combineAbortSignals', () => {
  test('uses the required signal when no optional signal is provided', () => {
    const required = new AbortController();
    const combined = combineAbortSignals(undefined, required.signal);

    expect(combined.aborted).toBe(false);
    required.abort();
    expect(combined.aborted).toBe(true);
  });

  test('observes both supplied signals', () => {
    const optional = new AbortController();
    const required = new AbortController();
    const combined = combineAbortSignals(optional.signal, required.signal);

    optional.abort();
    expect(combined.aborted).toBe(true);
  });

  test('enforces the earlier nested deadline before the timeout event can fire', () => {
    const caller = createTimedAbortSignal(5);
    const route = createTimedAbortSignal(60_000, caller);
    const combined = combineAbortSignals(route, new AbortController().signal);
    Bun.sleepSync(15);
    expect(combined.aborted).toBe(false);
    expect(() => throwIfDispatchExpired(combined)).toThrow('Provider request deadline exceeded');
  });
});
