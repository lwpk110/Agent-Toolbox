import { createInterface } from 'node:readline';
import { writeSync } from 'node:fs';

const service = process.argv[2];
let refreshed = false;
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (!('id' in msg)) return;
  const result = msg.method === 'initialize'
    ? { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'resource-uri-fixture', version: '1' } }
    : msg.method === 'tools/list'
      ? { tools: [{ name: 'safe', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
      : msg.method === 'resources/list'
        ? { resources: [
          { name: service === 'alpha' ? 'doc' : 'other', uri: 'fixture://shared/doc', description: 'resource-uri-private-description' },
          { name: 'only', uri: `fixture://${service}/only` },
          { name: 'duplicate', uri: `fixture://${service}/only`, description: 'resource-uri-private-description' },
          { name: 'case', uri: `Fixture://${service}/only` },
          ...(refreshed ? [{ name: 'refreshed', uri: `fixture://${service}/refreshed` }] : []),
        ] }
        : msg.method === 'tools/call' ? { content: [{ type: 'text', text: `${service}-safe-result` }] } : {};
  writeSync(1, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  if (msg.method === 'tools/call') {
    refreshed = true;
    writeSync(1, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
  }
});
