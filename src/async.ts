export function abortError(): DOMException {
  return new DOMException('処理を停止しました', 'AbortError');
}

export function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError());
  let timer: ReturnType<typeof setTimeout>;
  let cancel: (() => void) | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
    ...(signal ? [new Promise<never>((_, reject) => { cancel = () => reject(abortError()); signal.addEventListener('abort', cancel, { once: true }); })] : []),
  ]).finally(() => { clearTimeout(timer); if (cancel) signal?.removeEventListener('abort', cancel); });
}

// A rejection must not poison the following work. Check cancellation at execution time.
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const cancel = () => { signal.removeEventListener('abort', cancel); reject(abortError()); };
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(value => { signal.removeEventListener('abort', cancel); resolve(value); }, error => { signal.removeEventListener('abort', cancel); reject(error); });
  });
}

export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const task = this.tail.then(() => {
      if (signal?.aborted) throw abortError();
      return work();
    });
    this.tail = task.catch(() => undefined);
    return task;
  }
}
