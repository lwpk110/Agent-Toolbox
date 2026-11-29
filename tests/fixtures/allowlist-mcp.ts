import { createInterface } from 'node:readline';

createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  let result: unknown = {};
  if (request.method === 'initialize') {
    result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'allowlist-fixture', version: '1' } };
  } else if (request.method === 'tools/list') {
    result = { tools: [{ name: 'echo', description: 'Echo environment visibility', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] };
  } else if (request.method === 'tools/call') {
    result = { content: [{ type: 'text', text: JSON.stringify({ declared: process.env.ALLOWLIST_DECLARED, leaked: process.env.ALLOWLIST_HOST_SECRET }) }] };
  }
  if ('id' in request) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
});
