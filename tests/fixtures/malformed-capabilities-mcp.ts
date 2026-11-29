import { createInterface } from 'node:readline';
import { writeSync } from 'node:fs';

createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (!('id' in msg)) return;
  const result = msg.method === 'initialize'
    ? { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'metadata-fixture', version: '1' } }
    : msg.method === 'tools/list'
      ? { tools: [
        { name: 'safe', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        { name: '', inputSchema: { type: 'object' } },
        { name: 'bad_schema', inputSchema: [] },
      ] }
      : msg.method === 'resources/list'
        ? { resources: [
          { name: 'bad', uri: '%', description: 'private-payload-must-not-be-logged' },
          { name: 'good', uri: 'fixture://metadata/good' },
        ] }
        : msg.method === 'prompts/list'
          ? { prompts: [
            { name: 'good', arguments: [{ name: 'text', required: true }] },
            { name: 'bad', arguments: [{ name: 'text', required: 'yes' }] },
          ] }
          : msg.method === 'tools/call' ? { content: [{ type: 'text', text: 'metadata-safe-result' }] } : {};
  writeSync(1, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  if (msg.method === 'tools/call') {
    writeSync(1, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
  }
});
