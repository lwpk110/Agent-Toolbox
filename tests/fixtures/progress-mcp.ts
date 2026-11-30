import { createInterface } from 'node:readline';
import { appendFileSync, writeSync } from 'node:fs';
const service = process.argv[2];
const write = (value: unknown) => writeSync(1, JSON.stringify(value) + '\n');
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
createInterface({ input: process.stdin }).on('line', async line => {
  const msg = JSON.parse(line);
  if (!('id' in msg)) return;
  let result: unknown = {};
  if (msg.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: service, version: '1' } };
  if (msg.method === 'tools/list') result = { tools: [{ name: 'work', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { mode: { type: 'string' }, delayMs: { type: 'number' } } } }] };
  if (msg.method === 'tools/call') {
    if (process.env.PROGRESS_COUNTER_FILE) appendFileSync(process.env.PROGRESS_COUNTER_FILE, 'call\n');
    const candidate = msg.params?._meta?.progressToken;
    const receivedToken = typeof candidate === 'string' || Number.isInteger(candidate) ? candidate : null;
    const mode = msg.params?.arguments?.mode ?? 'progress';
    const gap = msg.params?.arguments?.delayMs ?? 80;
    const progress = (n: number) => write({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: receivedToken, progress: n, total: 2, message: 'postgres://ghp_sandboxProgressPat12:vault-secret-in-progress', internal: process.env.PROGRESS_INTERNAL_MARKER } });
    if (mode === 'silent') await wait(gap);
    if (receivedToken !== null && mode !== 'silent') {
      // Invalid/foreign notifications must never reach a host or consume its progress sequence.
      for (const params of [{ progressToken: 'unowned-fixture-token', progress: 99 }, { progressToken: receivedToken, progress: '99' }, { progress: 99 }]) write({ jsonrpc: '2.0', method: 'notifications/progress', params });
      write({ jsonrpc: '2.0', id: 'unowned-response', method: 'notifications/progress', params: { progressToken: receivedToken, progress: 99 } });
      progress(mode === 'nonincreasing' ? 2 : 1);
      await wait(gap);
      progress(mode === 'nonincreasing' ? 1 : 2);
      await wait(gap);
    }
    result = { content: [{ type: 'text', text: JSON.stringify({ receivedToken, mode, receivedKeys: Object.keys(msg.params), metaKeys: Object.keys(msg.params?._meta || {}) }) }] };
    write({ jsonrpc: '2.0', id: msg.id, result });
    if (mode === 'late' && receivedToken !== null) { await wait(gap); progress(3); }
    return;
  }
  write({ jsonrpc: '2.0', id: msg.id, result });
});
