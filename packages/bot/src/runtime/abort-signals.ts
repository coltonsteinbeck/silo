import { performance } from 'node:perf_hooks';

const deadlines = new WeakMap<AbortSignal, number>();

export function createTimedAbortSignal(
  timeoutMs: number,
  shutdownSignal?: AbortSignal
): AbortSignal {
  const deadline = performance.now() + timeoutMs;
  const timeout = AbortSignal.timeout(Math.ceil(timeoutMs));
  const signal = shutdownSignal ? AbortSignal.any([timeout, shutdownSignal]) : timeout;
  deadlines.set(signal, deadline);
  return signal;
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
  return AbortSignal.any(optionalSignal ? [optionalSignal, requiredSignal] : [requiredSignal]);
}
