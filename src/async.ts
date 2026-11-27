export function abortError(): DOMException {
  return new DOMException('処理を停止しました', 'AbortError');
}

export function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

// A rejection must not poison the following work. Check cancellation at execution time.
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
