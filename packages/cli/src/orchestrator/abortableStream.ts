/**
 * Yield what an async stream yields, but stop AT ONCE when `signal` aborts, even while the stream is waiting on a silent provider
 * (a plain for-await only notices an abort when the next chunk arrives). Result: how it ended.
 */
export async function* abortableStream<T>(
  stream: AsyncIterable<T>,
  signal?: AbortSignal,
): AsyncGenerator<T, 'done' | 'aborted', unknown> {
  const it = stream[Symbol.asyncIterator]();
  const aborted: Promise<'aborted'> | null = signal
    ? new Promise((resolve) => { if (signal.aborted) resolve('aborted'); else signal.addEventListener('abort', () => resolve('aborted'), { once: true }); })
    : null;
  for (;;) {
    const r = aborted ? await Promise.race([it.next(), aborted]) : await it.next();
    if (r === 'aborted') return 'aborted';
    if (r.done) return 'done';
    yield r.value;
  }
}
