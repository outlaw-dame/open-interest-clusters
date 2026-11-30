// Portable stand-in for `setTimeout` from node:timers/promises. It only uses the
// global timer and AbortSignal, and it rejects the same way Node does so callers
// that check `error.name` or `error.code` keep working.

class AbortError extends Error {
  code: string;

  constructor(options?: { cause?: unknown }) {
    super("The operation was aborted", options);
    this.code = "ABORT_ERR";
    this.name = "AbortError";
  }
}

export function abortableSleep(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(new AbortError({ cause: signal.reason }));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AbortError({ cause: signal?.reason }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
