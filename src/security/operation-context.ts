import { AsyncLocalStorage } from "node:async_hooks";

interface OperationContext {
  signal?: AbortSignal;
}

const operationContext = new AsyncLocalStorage<OperationContext>();

export function runWithOperationSignal<T>(
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return operationContext.run({ signal }, operation);
}

export function getOperationSignal(
  explicitSignal?: AbortSignal,
): AbortSignal | undefined {
  return explicitSignal ?? operationContext.getStore()?.signal;
}

export function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

export function linkAbortSignal(
  source: AbortSignal | undefined,
  target: AbortController,
): () => void {
  if (!source) return () => {};
  if (source.aborted) {
    target.abort(createAbortError());
    return () => {};
  }
  const onAbort = () => target.abort(createAbortError());
  source.addEventListener("abort", onAbort, { once: true });
  return () => source.removeEventListener("abort", onAbort);
}

export function abortableDelay(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  if (milliseconds <= 0) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function waitForSharedOperation<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  deadlineAt?: number,
  timeoutError: () => Error = () => new Error("Shared operation deadline exceeded"),
): Promise<T> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (deadlineAt !== undefined && deadlineAt <= Date.now()) return Promise.reject(timeoutError());
  if (!signal && deadlineAt === undefined) return promise;

  return new Promise<T>((resolve, reject) => {
    const timer = deadlineAt === undefined ? undefined : setTimeout(() => {
      cleanup();
      reject(timeoutError());
    }, Math.max(0, deadlineAt - Date.now()));
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (error: unknown) => { cleanup(); reject(error); },
    );
  });
}
