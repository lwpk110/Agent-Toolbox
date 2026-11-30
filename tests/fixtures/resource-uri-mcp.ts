import { createInterface } from 'node:readline';
import { writeSync } from 'node:fs';

const service = process.argv[2];
let refreshed = false;
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (!('id' in msg)) return;
  const result = msg.method === 'initialize'
    ? { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'resource-uri-fixture', version: '1' } }
    : msg.method === 'tools/list'
      ? { tools: [{ name: 'safe', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
      : msg.method === 'resources/list'
        ? { resources: [
          { name: service === 'alpha' ? 'doc' : 'other', uri: 'fixture://shared/doc', description: 'resource-uri-private-description' },
          ...(service === 'alpha' ? [{ name: 'error', uri: 'fixture://alpha/downstream-error' }] : []),
          { name: 'only', uri: `fixture://${service}/only` },
          { name: 'duplicate', uri: `fixture://${service}/only`, description: 'resource-uri-private-description' },
          { name: 'case', uri: `Fixture://${service}/only` },
          ...(refreshed ? [{ name: 'refreshed', uri: `fixture://${service}/refreshed` }] : []),
        ] }
        : msg.method === 'resources/read'
          ? { contents: [{ uri: msg.params.uri, text: `${service}-${msg.params.uri === 'fixture://shared/doc' ? 'shared' : 'resource'}-content` }] }
          : msg.method === 'prompts/list' ? { prompts: [{ name: 'greet', arguments: [{ name: 'who', required: true }] }] }
            : msg.method === 'prompts/get' ? { description: 'private-prompt-description', messages: [{ role: 'user', content: { type: 'text', text: `${service}:${msg.params.name}:${msg.params.arguments?.who}` } }] }
              : msg.method === 'tools/call' ? { content: [{ type: 'text', text: `${service}-safe-result` }] } : {};
  const response = msg.method === 'resources/read' && msg.params.uri === 'fixture://alpha/downstream-error'
    ? { jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'downstream read denied' } }
    : { jsonrpc: '2.0', id: msg.id, result };
  writeSync(1, JSON.stringify(response) + '\n');
  if (msg.method === 'tools/call') {
    refreshed = true;
    writeSync(1, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
  }
});
