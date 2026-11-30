import { createInterface } from 'node:readline';
import { writeSync } from 'node:fs';

const service = process.argv[2];
const variant = process.argv[3];
let initialized = false;
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (!('id' in msg)) return;
  // A repeated host-driven handshake must not silently look successful.
  if (msg.method === 'initialize' && initialized) process.exit(1);
  const instructions = service === 'alpha'
    ? 'alpha-visible-instructions ghp_sandboxInstructionsPat12 vault-secret-in-instructions'
    : service === 'beta' ? 'beta-visible-instructions'
      : variant === 'empty' ? '' : variant === 'nonstring' ? { not: 'a string' } : 'gamma-should-not-appear';
  const result = msg.method === 'initialize'
    ? { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: service, version: '1' }, ...(service === 'gamma' && variant === 'missing' ? {} : { instructions }) }
    : msg.method === 'tools/list'
      ? { tools: [{ name: 'safe', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
      : msg.method === 'resources/list'
        ? { resources: service === 'gamma' ? [] : [{ uri: 'fixture://shared/doc', name: 'shared' }] }
        : msg.method === 'tools/call'
          ? { content: [{ type: 'text', text: `${service}-safe-result` }] }
          : {};
  if (msg.method === 'initialize') initialized = true;
  writeSync(1, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
});
