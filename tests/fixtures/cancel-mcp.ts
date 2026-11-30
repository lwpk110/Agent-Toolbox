import fs from 'node:fs';
import { createInterface } from 'node:readline';

const service = process.argv[2] || 'alpha';
const uri = `fixture://${service}/slow`;
const file = process.env.CANCEL_EFFECT_FILE;
const effect = (line: string) => { if (file) fs.appendFileSync(file, `${line}\n`); };
const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id: unknown, result: unknown) => send({ jsonrpc: '2.0', id, result });
const pending = new Map<string | number, { timer: ReturnType<typeof setTimeout>; progress?: ReturnType<typeof setInterval>; ignore: boolean }>();
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'notifications/cancelled') {
    effect(`cancelled:${JSON.stringify(msg.params)}`);
    const call = pending.get(msg.params?.requestId);
    if (call && !call.ignore) { clearTimeout(call.timer); clearInterval(call.progress); pending.delete(msg.params.requestId); }
    return;
  }
  if (!('id' in msg)) return;
  if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {}, prompts: {}, completions: {} }, serverInfo: { name: service, version: '1' } });
  if (msg.method === 'tools/list') return reply(msg.id, { tools: [{ name: 'work', description: 'Cancellable fixture work', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { delayMs: { type: 'number' }, mode: { type: 'string' } } } }] });
  if (msg.method === 'resources/list') return reply(msg.id, { resources: [{ uri, name: 'slow', mimeType: 'text/plain' }] });
  if (msg.method === 'resources/templates/list') return reply(msg.id, { resourceTemplates: [] });
  if (msg.method === 'prompts/list') return reply(msg.id, { prompts: [{ name: 'slow', description: 'Slow prompt', arguments: [] }] });
  if (!['tools/call', 'resources/read', 'prompts/get', 'completion/complete'].includes(msg.method)) return reply(msg.id, {});
  effect(`started:${msg.method}:${msg.id}`);
  const delayMs = msg.params?.arguments?.delayMs ?? 400;
  const progressToken = msg.params?._meta?.progressToken;
  let progress = 0;
  const progressTimer = progressToken === undefined ? undefined : setInterval(() => send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ++progress, message: 'fixture working' } }), 40);
  const timer = setTimeout(() => {
    pending.delete(msg.id); clearInterval(progressTimer);
    effect(`done:${msg.method}:${msg.id}`);
    const result = msg.method === 'tools/call' ? { content: [{ type: 'text', text: JSON.stringify({ downstreamId: msg.id }) }] }
      : msg.method === 'resources/read' ? { contents: [{ uri, text: 'finished' }] }
      : msg.method === 'prompts/get' ? { messages: [{ role: 'user', content: { type: 'text', text: 'finished' } }] }
      : { completion: { values: ['finished'], total: 1, hasMore: false } };
    reply(msg.id, result);
  }, delayMs);
  pending.set(msg.id, { timer, progress: progressTimer, ignore: msg.params?.arguments?.mode === 'ignore-cancel' });
});
