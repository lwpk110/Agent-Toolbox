import { createInterface } from 'node:readline';
import { writeSync } from 'node:fs';

const service = process.argv[2];
let refreshed = false;
const templates = service === 'alpha'
  ? [
    { uriTemplate: 'fixture://tmpl/{id}', name: 'tmpl' },
    { uriTemplate: 'fixture://alpha/{name}', name: 'alpha_tmpl' },
    { uriTemplate: 'fixture://doc/{id}', name: 'doc' },
    { uriTemplate: 'fixture://tmpl/{id}', name: 'duplicate' },
    { uriTemplate: 'fixture://bad/%', name: 'bad_percent' },
    { uriTemplate: 'fixture://bad/{id', name: 'bad_expression' },
  ]
  : [
    { uriTemplate: 'fixture://tmpl/{id}', name: 'tmpl' },
    { uriTemplate: 'fixture://beta/{name}', name: 'beta_tmpl' },
    { uriTemplate: 'fixture://doc/{name}', name: 'doc' },
  ];

createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (!('id' in msg)) return;
  const result = msg.method === 'initialize'
    ? { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'resource-template-fixture', version: '1' } }
    : msg.method === 'tools/list'
      ? { tools: [{ name: 'safe', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
      : msg.method === 'resources/templates/list'
        ? { resourceTemplates: [...templates, ...(refreshed ? [{ uriTemplate: `fixture://${service}/refreshed/{name}`, name: 'refreshed' }] : [])].map(template => ({ ...template, description: 'resource-template-private-description' })) }
        : msg.method === 'resources/list'
          ? { resources: service === 'beta'
            ? [{ uri: 'fixture://tmpl/solid', name: 'solid' }]
            : [{ uri: 'fixture://alpha/concrete', name: 'concrete' }] }
          : msg.method === 'resources/read'
            ? { contents: [{ uri: msg.params.uri, text: `${service}:${msg.params.uri}` }] }
            : msg.method === 'tools/call'
              ? { content: [{ type: 'text', text: `${service}-safe-result` }] }
              : {};
  writeSync(1, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  if (msg.method === 'tools/call') {
    refreshed = true;
    writeSync(1, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
  }
});
