import { appendFileSync, createReadStream, readFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

// Behaviour is driven by a control file so the test can break and heal the service:
//   up    -> serve normally
//   down  -> exit immediately on start (a restart that cannot succeed)
//   hang  -> start, but never answer anything after initialize
const control = process.env.RESILIENCE_CONTROL || '';
const pidLog = process.env.RESILIENCE_PID_LOG || '';
const mode = () => { try { return readFileSync(control, 'utf8').trim(); } catch { return 'up'; } };

if (pidLog) appendFileSync(pidLog, `${process.pid}\n`);
if (mode() === 'down') process.exit(3);

let initialized = false;
const reply = (id: unknown, body: Record<string, unknown>) => writeSync(1, JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
createInterface({ input: createReadStream('', { fd: 0, autoClose: false }) }).on('line', line => {
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'notifications/initialized') { initialized = true; return; }
  if (!('id' in msg)) return;
  if (msg.method === 'initialize') {
    reply(msg.id, { result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'resilience-fixture', version: '1' } } });
    return;
  }
  if (mode() === 'hang') return;
  if (msg.method === 'ping') { reply(msg.id, { result: {} }); return; }
  if (msg.method === 'tools/list' && initialized) {
    reply(msg.id, { result: { tools: [
      { name: 'whoami', description: 'Returns the downstream pid', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'crash', description: 'Exits the downstream process', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    ] } });
    return;
  }
  if (msg.method === 'tools/call') {
    if (msg.params?.name === 'crash') process.exit(7);
    reply(msg.id, { result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, source: 'real-downstream' }) }] } });
    return;
  }
  reply(msg.id, { error: { code: -32601, message: 'Method not found' } });
});
