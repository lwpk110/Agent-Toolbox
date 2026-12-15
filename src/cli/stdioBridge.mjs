import { createReadStream, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const output = message => writeSync(1, JSON.stringify(message) + '\n');
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function* readSse(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let event = 'message';
  let data = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += value;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
        if (!line) {
          if (event === 'message' && data.length) yield data.join('\n');
          event = 'message';
          data = [];
        } else if (line.startsWith('event:')) {
          event = line.slice(6).replace(/^ /, '');
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function isRetryableNetworkError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  if (error instanceof TypeError) return true;
  const code = error.code || error.cause?.code;
  return typeof code === 'string' && [
    'ECONNREFUSED',
    'ECONNRESET',
    'EPIPE',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
  ].includes(code);
}

export async function runStdioBridge({ baseUrl, resolveBaseUrl, host, bot = '', transport = 'stdio', credentials }) {
  let currentBaseUrl = (baseUrl || '').replace(/\/+$/, '');
  let session;
  let cachedInitialize = null;
  let sawInitialized = false;
  let reinitSeq = 0;
  let recoveryPromise = null;
  let chain = Promise.resolve();
  // Lifetime covers every in-flight fetch so SIGTERM/EOF can unblock await chain.
  const lifetime = new AbortController();
  const headers = (active = session) => ({
    ...credentials(),
    ...(host ? { 'X-Toolbox-Host': host } : {}),
    ...(bot ? { 'X-Toolbox-Bot': bot } : {}),
    ...(transport ? { 'X-Toolbox-Transport': transport } : {}),
    ...(active ? { 'Mcp-Session-Id': active.id } : {}),
  });

  async function refreshBaseUrl(options = { spawn: true }) {
    if (typeof resolveBaseUrl === 'function') {
      const resolved = await resolveBaseUrl(options);
      if (resolved) {
        currentBaseUrl = resolved.replace(/\/+$/, '');
      }
    }
    return currentBaseUrl;
  }

  async function subscribe(active, ready) {
    const signal = AbortSignal.any([active.controller.signal, lifetime.signal]);
    let signaledReady = false;
    let backoffMs = 500;
    while (!signal.aborted) {
      try {
        const response = await fetch(`${currentBaseUrl}/api/mcp/sse`, {
          headers: { ...headers(active), Accept: 'text/event-stream' }, signal,
        });
        if (response.status === 404 && active.connected) {
          if (session === active) session = undefined;
          active.controller.abort();
          if (cachedInitialize && !lifetime.signal.aborted) {
            void reestablishSession({ spawn: false }).catch((err) => {
              if (!lifetime.signal.aborted) {
                console.error(`[stdio] Background session recovery failed: ${String(err)}`);
              }
            });
          }
          return;
        }
        if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`);
        active.connected = true;
        backoffMs = 500;
        if (!signaledReady) {
          signaledReady = true;
          ready();
        }
        for await (const data of readSse(response.body)) {
          if (signal.aborted) return;
          try {
            const message = JSON.parse(data);
            if (message?.jsonrpc === '2.0' && !('id' in message) &&
              ['notifications/tools/list_changed', 'notifications/progress'].includes(message.method)) {
              if (active.initializing) active.notifications.push(message);
              else output(message);
            }
          } catch { console.error('[stdio] Ignored malformed SSE event'); }
        }
      } catch (error) {
        if (!signal.aborted) {
          console.error(`[stdio] SSE disconnected: ${String(error)}`);
          await refreshBaseUrl({ spawn: false }).catch(() => {});
        }
      }
      await delay(backoffMs, undefined, { signal }).catch(() => {});
      backoffMs = Math.min(backoffMs * 2, 5000);
    }
  }

  async function closeSession(active, { skipDelete = false } = {}) {
    if (!active) return;
    if (session === active) session = undefined;
    active.controller.abort();
    if (skipDelete) return;
    try {
      // Intentionally not tied to lifetime: shutdown still needs a best-effort DELETE
      // after aborting in-flight work so the gateway can close notification streams.
      await fetch(`${currentBaseUrl}/api/mcp`, {
        method: 'DELETE', headers: headers(active), signal: AbortSignal.timeout(1000),
      });
    } catch { /* Idle expiration also covers a disconnected gateway. */ }
  }

  async function sendInitialize(initPayload, timeoutMs = 10000) {
    if (!currentBaseUrl) await refreshBaseUrl({ spawn: true });
    const response = await fetch(`${currentBaseUrl}/api/mcp/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers(undefined) },
      body: JSON.stringify(initPayload),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), lifetime.signal]),
    });
    if (!response.ok) {
      const err = new Error(`Gateway HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    const reply = await response.json();
    const id = response.headers.get('mcp-session-id');
    if (!id) {
      return { reply, nextSession: null };
    }
    const controller = new AbortController();
    const next = { id, controller, connected: false, initializing: true, notifications: [] };
    session = next;
    try {
      // Both the response and the notification stream must be ready before the host makes calls.
      await new Promise((resolve, reject) => {
        const timeoutSignal = AbortSignal.timeout(10000);
        const signal = AbortSignal.any([controller.signal, timeoutSignal, lifetime.signal]);
        const fail = () => reject(new Error('Session SSE connection closed or timed out'));
        signal.addEventListener('abort', fail, { once: true });
        next.subscribePromise = subscribe(next, () => {
          signal.removeEventListener('abort', fail);
          resolve(undefined);
        });
      });
      return { reply, nextSession: next };
    } catch (error) {
      await closeSession(next);
      throw error;
    }
  }

  async function reestablishSession({ spawn = true } = {}) {
    if (recoveryPromise) return recoveryPromise;
    recoveryPromise = (async () => {
      const previous = session;
      if (previous) {
        await closeSession(previous, { skipDelete: true });
      }
      await refreshBaseUrl({ spawn });
      if (!cachedInitialize || lifetime.signal.aborted) return null;
      const initRequest = {
        jsonrpc: '2.0',
        id: `__bridge_reinit_${++reinitSeq}`,
        method: 'initialize',
        params: cachedInitialize.params,
      };
      const { nextSession } = await sendInitialize(initRequest);
      if (!nextSession) {
        throw new Error('Gateway did not issue Mcp-Session-Id on re-initialize');
      }
      if (sawInitialized) {
        const notifyRes = await fetch(`${currentBaseUrl}/api/mcp/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers(nextSession) },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
          signal: AbortSignal.any([AbortSignal.timeout(10000), lifetime.signal]),
        });
        if (!notifyRes.ok && notifyRes.status !== 202 && notifyRes.status !== 204) {
          const err = new Error(`Gateway HTTP ${notifyRes.status} on notifications/initialized`);
          err.status = notifyRes.status;
          await closeSession(nextSession);
          throw err;
        }
      }
      nextSession.initializing = false;
      for (const notification of nextSession.notifications.splice(0)) output(notification);
      return nextSession;
    })().finally(() => {
      recoveryPromise = null;
    });
    return recoveryPromise;
  }

  async function forward(message) {
    const calls = Array.isArray(message) ? message : [message];
    const initCall = calls.find(item => item?.method === 'initialize');
    if (initCall) {
      cachedInitialize = { params: initCall.params };
    }
    if (calls.some(item => item?.method === 'notifications/initialized')) {
      sawInitialized = true;
    }

    const isInitRequest = calls.length > 0 && calls.every(item => item?.method === 'initialize');
    const isCancelNotification = calls.length > 0 && calls.every(item => item?.method === 'notifications/cancelled');
    const isInitializedOnly = calls.length > 0 && calls.every(item => item?.method === 'notifications/initialized');

    if (isCancelNotification) {
      try {
        await fetch(`${currentBaseUrl}/api/mcp/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers(session) },
          body: JSON.stringify(message),
          signal: AbortSignal.any([AbortSignal.timeout(5000), lifetime.signal]),
        });
      } catch { /* best-effort cancellation */ }
      return;
    }

    const progress = calls.some(item => item?.method === 'tools/call' &&
      (typeof item.params?._meta?.progressToken === 'string' || Number.isInteger(item.params?._meta?.progressToken)));
    const timeout = progress ? Number(process.env.TOOLBOX_DOWNSTREAM_TIMEOUT_MS) || 30000 : 10000;

    const maxAttempts = 3;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (lifetime.signal.aborted) return;
      try {
        if (isInitRequest) {
          const previous = session;
          if (previous) await closeSession(previous, { skipDelete: true });
          const { reply, nextSession } = await sendInitialize(message, timeout);
          output(reply);
          if (nextSession) {
            nextSession.initializing = false;
            for (const notification of nextSession.notifications.splice(0)) output(notification);
          }
          return;
        }

        if (!session && cachedInitialize) {
          await reestablishSession({ spawn: true });
          if (isInitializedOnly) return;
        }

        const active = session;
        const response = await fetch(`${currentBaseUrl}/api/mcp/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers(active) },
          body: JSON.stringify(message),
          signal: AbortSignal.any([AbortSignal.timeout(timeout), lifetime.signal]),
        });

        if (response.status === 202 || response.status === 204) return;
        if (response.ok) {
          const reply = await response.json();
          output(reply);
          return;
        }

        const status = response.status;
        const bodyText = await response.text().catch(() => '');
        const isSessionError = status === 404 ||
          (status === 400 && (!active || /session/i.test(bodyText)));

        if (status === 401) {
          lastError = new Error(`Gateway HTTP 401`);
          if (attempt < maxAttempts) {
            const prevUrl = currentBaseUrl;
            await refreshBaseUrl({ spawn: true });
            // If gateway moved to a new URL, the old session ID is invalid there.
            if (currentBaseUrl !== prevUrl && cachedInitialize) {
              await reestablishSession({ spawn: true });
              if (isInitializedOnly) return;
            }
            continue;
          }
          throw lastError;
        }

        if (isSessionError && cachedInitialize) {
          lastError = new Error(`Gateway HTTP ${status}`);
          if (attempt < maxAttempts) {
            await reestablishSession({ spawn: true });
            if (isInitializedOnly) return;
            continue;
          }
          throw lastError;
        }

        if ((status === 502 || status === 503) && attempt < maxAttempts) {
          lastError = new Error(`Gateway HTTP ${status}`);
          await delay(150 * attempt, undefined, { signal: lifetime.signal }).catch(() => {});
          await refreshBaseUrl({ spawn: true });
          continue;
        }

        throw new Error(`Gateway HTTP ${status}`);
      } catch (error) {
        if (lifetime.signal.aborted) return;
        lastError = error;
        const status = error?.status;
        const retryableStatus = status === 401 || status === 404 || status === 502 || status === 503;
        const retryableNet = isRetryableNetworkError(error);
        const isTimeout = error?.name === 'TimeoutError';
        // Bound timeout retries to a single retry (attempt === 1) to avoid long hangs.
        const canRetry = attempt < maxAttempts && (retryableStatus || retryableNet) && (!isTimeout || attempt === 1);
        if (!canRetry) {
          break;
        }
        if (session) {
          await closeSession(session, { skipDelete: true });
        }
        await delay(150 * attempt, undefined, { signal: lifetime.signal }).catch(() => {});
        await refreshBaseUrl({ spawn: true }).catch(() => {});
      }
    }

    if (lifetime.signal.aborted) return;
    console.error(`[stdio] Gateway unavailable: ${String(lastError)}`);
    const errors = calls
      .filter(item => item && typeof item === 'object' && 'id' in item)
      .map(item => rpcError(item.id, -32006, '网关不可用，请先运行 bun run dev'));
    if (errors.length) output(Array.isArray(message) ? errors : errors[0]);
  }

  const stdinStream = createReadStream('', { fd: 0, autoClose: false });
  const input = createInterface({ input: stdinStream, crlfDelay: Infinity });
  function handleLine(line) {
    if (!line.trim() || lifetime.signal.aborted) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      chain = chain.then(() => output(rpcError(null, -32700, 'Parse error')));
      return;
    }
    // Cancellation must overtake the call it cancels.
    if (message?.method === 'notifications/cancelled') void forward(message);
    else chain = chain.then(() => forward(message));
  }
  input.on('line', handleLine);

  let exiting = false;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  /**
   * Tear down the bridge.
   * - EOF (stdin close): process.exit(0) is enough.
   * - SIGTERM/SIGINT: Node + undici can refuse to honor process.exit while an SSE
   *   body reader remains locked after a signal. Pre-#80 binaries relied on the
   *   default SIGTERM disposition (no handler). After best-effort DELETE, escalate
   *   to SIGKILL so test afterEach hooks and host stop sequences are not stuck.
   */
  const finish = async (hard) => {
    if (exiting) return;
    exiting = true;
    input.removeListener('line', handleLine);
    try { input.close(); } catch { /* already closed */ }
    try { stdinStream.destroy(); } catch { /* already closed */ }
    lifetime.abort();
    const activeSession = session;
    activeSession?.controller.abort();
    try {
      await Promise.race([chain, delay(1000).catch(() => {})]);
    } catch { /* ignore forward errors during shutdown */ }
    try {
      await closeSession(activeSession);
    } catch { /* best-effort */ }
    try {
      await Promise.race([activeSession?.subscribePromise, delay(500)]);
    } catch { /* best-effort SSE reader teardown */ }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (hard) {
      if (process.platform !== 'win32' && typeof Bun === 'undefined') {
        try { process.kill(process.pid, 'SIGKILL'); } catch { /* already exiting */ }
      }
    }
    if (typeof Bun !== 'undefined') process.exit(0);
    // Let Node finish closing undici and Web Stream handles. Forcing process.exit
    // while an SSE reader is unwinding can abort Node on Windows (0xC0000409).
    process.exitCode = 0;
    resolveDone();
  };
  const onSignal = () => { void finish(true); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  input.once('close', () => { void finish(false); });
  await done;
}
