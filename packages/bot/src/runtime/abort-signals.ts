import { performance } from 'node:perf_hooks';

const deadlines = new WeakMap<AbortSignal, number>();

export function createTimedAbortSignal(
  timeoutMs: number,
  shutdownSignal?: AbortSignal
): AbortSignal {
  const deadline = performance.now() + timeoutMs;
  const timeout = AbortSignal.timeout(Math.ceil(timeoutMs));
  deadlines.set(timeout, deadline);
  return combineAbortSignals(shutdownSignal, timeout);
}

export function throwIfDispatchExpired(signal?: AbortSignal): void {
  signal?.throwIfAborted();
  const deadline = signal && deadlines.get(signal);
  if (deadline !== undefined && performance.now() >= deadline) {
    throw new globalThis.DOMException('Provider request deadline exceeded', 'TimeoutError');
  }
}

export function combineAbortSignals(
  optionalSignal: AbortSignal | undefined,
  requiredSignal: AbortSignal
): AbortSignal {
  if (!optionalSignal) return requiredSignal;
  const signal = AbortSignal.any([optionalSignal, requiredSignal]);
  const deadline = Math.min(
    deadlines.get(optionalSignal) ?? Infinity,
    deadlines.get(requiredSignal) ?? Infinity
  );
  if (Number.isFinite(deadline)) deadlines.set(signal, deadline);
  return signal;
}
