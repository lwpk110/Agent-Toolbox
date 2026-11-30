import { createInterface } from 'node:readline';
import { writeSync } from 'node:fs';

const service = process.argv[2];
let refreshed = false;
const templates = service === 'alpha'
  ? [
    'fixture://tmpl/{+rest}', 'fixture://tmpl/{id}', 'fixture://alpha/{name}', 'app://s{?q,page}',
    'm{;lang,page}', 'foo/{var*}', 'foo/{var}',
  ]
  : service === 'beta' ? ['fixture://tmpl/{id}', 'fixture://beta/{name}'] : ['fixture://gamma/{id}'];

createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (!('id' in msg)) return;
  const method = msg.method;
  const params = msg.params || {};
  const hasCompletions = service !== 'gamma';
  const result = method === 'initialize'
    ? { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {}, prompts: {}, ...(hasCompletions ? { completions: {} } : {}) }, serverInfo: { name: 'completion-fixture', version: '1' } }
    : method === 'tools/list'
      ? { tools: [{ name: 'safe', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
      : method === 'prompts/list'
        ? { prompts: [{ name: service === 'gamma' ? 'flag' : 'greet', arguments: [{ name: 'who' }, { name: 'lang' }], description: 'completion-private-description' }] }
        : method === 'resources/list'
          ? { resources: service === 'beta'
            ? [{ uri: 'fixture://tmpl/solid', name: 'solid' }, { uri: 'fixture://beta/concrete', name: 'concrete' }]
            : service === 'gamma' ? [{ uri: 'fixture://gamma/only', name: 'only' }] : [] }
          : method === 'resources/templates/list'
            ? { resourceTemplates: [...templates, ...(refreshed ? [`fixture://${service}/refreshed/{name}`] : [])].map((uriTemplate, index) => ({ uriTemplate, name: `tmpl${index}`, description: 'completion-private-description' })) }
            : method === 'resources/read'
              ? { contents: [{ uri: params.uri, text: `${service}:${params.uri}` }] }
              : method === 'completion/complete'
              ? params.argument?.value === 'many'
                ? { completion: { values: Array.from({ length: 101 }, (_, index) => `alpha-suggestion-${index}`), total: 101, hasMore: true } }
                : { completion: { values: [service === 'gamma' ? 'gamma-should-not-complete' : `${service}:${params.ref?.type}:${params.ref?.name ?? params.ref?.uri}:${params.argument?.name}:${params.argument?.value}:${JSON.stringify(params.context?.arguments || {})}`] } }
                : method === 'tools/call'
                  ? { content: [{ type: 'text', text: `${service}-safe-result` }] }
                  : {};
  writeSync(1, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  if (method === 'tools/call') {
    refreshed = true;
    writeSync(1, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
  }
});
