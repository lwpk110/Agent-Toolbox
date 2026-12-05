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

export async function runStdioBridge({ baseUrl, host, credentials }) {
  baseUrl = baseUrl.replace(/\/$/, '');
  let session;
  let chain = Promise.resolve();
  // Lifetime covers every in-flight fetch so SIGTERM/EOF can unblock await chain.
  const lifetime = new AbortController();
  const headers = (active = session) => ({
    ...credentials(),
    ...(host ? { 'X-Toolbox-Host': host } : {}),
    ...(active ? { 'Mcp-Session-Id': active.id } : {}),
  });

  async function subscribe(active, ready) {
    const signal = AbortSignal.any([active.controller.signal, lifetime.signal]);
    while (!signal.aborted) {
      try {
        const response = await fetch(`${baseUrl}/api/mcp/sse`, {
          headers: { ...headers(active), Accept: 'text/event-stream' }, signal,
        });
        if (response.status === 404 && active.connected) return;
        if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`);
        active.connected = true;
        ready();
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
        if (!signal.aborted) console.error(`[stdio] SSE disconnected: ${String(error)}`);
      }
      await delay(500, undefined, { signal }).catch(() => {});
    }
  }

  async function closeSession(active) {
    if (!active) return;
    if (session === active) session = undefined;
    active.controller.abort();
    try {
      // Intentionally not tied to lifetime: shutdown still needs a best-effort DELETE
      // after aborting in-flight work so the gateway can close notification streams.
      await fetch(`${baseUrl}/api/mcp`, {
        method: 'DELETE', headers: headers(active), signal: AbortSignal.timeout(1000),
      });
    } catch { /* Idle expiration also covers a disconnected gateway. */ }
  }

  async function forward(message) {
    const calls = Array.isArray(message) ? message : [message];
    const progress = calls.some(item => item?.method === 'tools/call' &&
      (typeof item.params?._meta?.progressToken === 'string' || Number.isInteger(item.params?._meta?.progressToken)));
    const timeout = progress ? Number(process.env.TOOLBOX_DOWNSTREAM_TIMEOUT_MS) || 30000 : 10000;
    const active = session;
    try {
      const response = await fetch(`${baseUrl}/api/mcp/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers(active) },
        body: JSON.stringify(message),
        signal: AbortSignal.any([AbortSignal.timeout(timeout), lifetime.signal]),
      });
      if (response.status === 202 || response.status === 204) return;
      if (!response.ok) {
        if (response.status === 404 && active === session && active) {
          session = undefined;
          active.controller.abort();
        }
        throw new Error(`Gateway HTTP ${response.status}`);
      }

      const reply = await response.json();
      const id = response.headers.get('mcp-session-id');
      if (id && !active && calls.some(item => item?.method === 'initialize')) {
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
          output(reply);
          next.initializing = false;
          for (const notification of next.notifications.splice(0)) output(notification);
        } catch (error) {
          await closeSession(next);
          throw error;
        }
      } else {
        output(reply);
      }
    } catch (error) {
      if (lifetime.signal.aborted) return;
      console.error(`[stdio] Gateway unavailable: ${String(error)}`);
      const errors = calls
        .filter(item => item && typeof item === 'object' && 'id' in item)
        .map(item => rpcError(item.id, -32006, '网关不可用，请先运行 bun run dev'));
      if (errors.length) output(Array.isArray(message) ? errors : errors[0]);
    }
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
