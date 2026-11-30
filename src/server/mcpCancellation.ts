import { AsyncLocalStorage } from 'node:async_hooks';

/** Call-local cancellation follows asynchronous routing without sharing host ids downstream. */
export const mcpCancellation = new AsyncLocalStorage<AbortSignal>();
const forwarded = new Set(['tools/call', 'resources/read', 'prompts/get', 'completion/complete']);
export const isCancellableMethod = (method: string) => forwarded.has(method);

/** Subscribe only for forwarded requests, never for connection discovery or initialize. */
export function onMcpCancellation(method: string, cancel: (reason?: string) => void): () => void {
  const signal = isCancellableMethod(method) ? mcpCancellation.getStore() : undefined;
  if (!signal) return () => {};
  const abort = () => cancel(typeof signal.reason === 'string' ? signal.reason : undefined);
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  return () => signal.removeEventListener('abort', abort);
}
