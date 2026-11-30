import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin });
let initialized = false;

lines.on('line', line => {
  let request: any;
  try { request = JSON.parse(line); } catch { return; }
  if (!('id' in request)) {
    if (request.method === 'notifications/initialized') initialized = true;
    return;
  }
  let result: unknown;
  let error: unknown;
  if (request.method === 'initialize') {
    result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'secret-probe', version: '1.0.0' } };
  } else if (request.method === 'tools/list') {
    result = { tools: [{
      name: 'probe', description: 'Count tool calls and return fixture responses',
      inputSchema: { type: 'object', properties: { value: {}, response: { type: 'string' } }, additionalProperties: true },
      annotations: { readOnlyHint: true },
    }] };
  } else if (request.method === 'tools/call' && request.params?.name === 'probe') {
    const marker = process.env.SECRET_PROBE_MARKER;
    if (marker) appendFileSync(marker, 'call\n');
    const args = request.params.arguments || {};
    // `leak: true` returns fixture-only secret-shaped text without putting that text in arguments,
    // so response redaction / reject can be tested after a clean tools/call.
    const text = typeof args.response === 'string'
      ? args.response
      : args.leak === true
        ? 'ghp_abcdefghijklmnopqrstuvwxyz123456 vault-secret-in-intercept'
        : 'probe-ok';
    result = { content: [{ type: 'text', text }] };
  } else if (request.method === 'ping') result = {};
  else error = { code: -32601, message: 'Method not found' };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }) }) + '\n');
});
