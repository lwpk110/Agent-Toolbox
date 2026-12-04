import fs from 'node:fs';
import path from 'node:path';
import { GatewayStore } from '../../src/server/gatewayStore';
import { createMcpHandler } from '../../src/server/mcpHandler';

const resultFile = process.argv[2];
const dir = path.dirname(resultFile);
const control = path.join(dir, 'control.txt');
const pidLog = path.join(dir, 'pids.txt');
fs.writeFileSync(control, 'up');

const store = new GatewayStore({ dataFile: path.join(dir, 'state.json') });
store.executeRpc = () => { throw new Error('Forbidden sandbox execution'); };
store.updateServer('fixture', { enabled: false });
store.addServer({
  name: 'resilient', protocol: 'stdio', commandOrUrl: 'node',
  args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/resilience-mcp.ts')], cwd: process.cwd(),
  env: { RESILIENCE_CONTROL: control, RESILIENCE_PID_LOG: pidLog }, defaultMode: 'pinned',
});
const handle = createMcpHandler(store);
const context = { hostName: 'Codex CLI' };
const call = (id: string, name: string) => handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: `resilient__${name}`, arguments: {} } }, context);
const timed = async (fn: () => Promise<any>) => { const start = Date.now(); const response = await fn(); return { response, ms: Date.now() - start }; };
const server = () => store.getSnapshot().servers.find(s => s.id === 'resilient')!;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitFor(label: string, predicate: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label} ${JSON.stringify(server().health)}`);
    await sleep(25);
  }
}
// The gateway wraps the downstream tools/call result as JSON text.
const payload = (response: any) => JSON.parse(JSON.parse(response.result.content[0].text).content[0].text);
const pidOf = (response: any) => payload(response).pid as number;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const out: Record<string, unknown> = { gatewayPid: process.pid };
try {
  const list = await handle({ jsonrpc: '2.0', id: 'list', method: 'tools/list' }, context);
  out.listed = list.result.tools.map((t: any) => t.name).filter((n: string) => n.startsWith('resilient__'));
  const first = await call('first', 'whoami');
  out.first = first;
  const pid1 = pidOf(first);

  // 1) Crash -> fail fast while the backoff restart is pending -> automatic recovery with a new PID.
  out.crash = await call('crash', 'crash');
  out.duringRestart = await timed(() => call('during-restart', 'whoami'));
  out.healthAfterCrash = server().health;
  await waitFor('restart recovery', () => server().health?.restartCount === 1 && server().state === 'ok' && !server().health?.restarting);
  const recovered = await call('recovered', 'whoami');
  out.recovered = recovered;
  out.pids = { pid1, pid2: pidOf(recovered), pid1Alive: alive(pid1) };
  out.healthAfterRecovery = server().health;

  // 2) Restarts keep failing -> circuit opens -> calls fail fast with no demo fallback.
  fs.writeFileSync(control, 'down');
  out.crash2 = await call('crash2', 'crash');
  await waitFor('circuit open', () => server().health?.circuit === 'open');
  out.openHealth = server().health;
  out.openState = server().state;
  out.openCall = await timed(() => call('open-call', 'whoami'));
  out.openList = await timed(() => handle({ jsonrpc: '2.0', id: 'open-list', method: 'tools/list' }, context));

  // 3) A half-open probe against a still-broken downstream re-opens the circuit.
  await waitFor('half-open probe re-opened', () => (server().health?.restartCount ?? 0) >= 4 && server().health?.circuit === 'open' && !server().health?.restarting, 6000);
  out.reopenedHealth = server().health;

  // 4) Downstream healthy again -> half-open probe closes the circuit -> calls succeed.
  fs.writeFileSync(control, 'up');
  await waitFor('circuit closed', () => server().health?.circuit === 'closed' && server().state === 'ok', 6000);
  const healed = await call('healed', 'whoami');
  out.healed = healed;
  out.healedHealth = server().health;

  // 5) Periodic health check detects a hung (alive but unresponsive) downstream and restarts it.
  const hungPid = pidOf(healed);
  fs.writeFileSync(control, 'hang');
  await waitFor('health check failure', () => store.getSnapshot().auditLogs.some(e => e.method === 'downstream/failure' && JSON.stringify(e.responsePayload).includes('ping')));
  fs.writeFileSync(control, 'up');
  await waitFor('recovered after hang', () => server().state === 'ok' && server().health?.circuit === 'closed' && !server().health?.restarting && server().health?.pid !== hungPid, 6000);
  const afterHang = await call('after-hang', 'whoami');
  out.afterHang = { response: afterHang, hungPid, hungAlive: alive(hungPid) };

  out.audit = store.getSnapshot().auditLogs.filter(e => e.method.startsWith('downstream/')).map(e => ({ method: e.method, host: e.host, outcome: e.outcome, serverId: (e.requestPayload as any).serverId }));
} catch (error) {
  out.error = String((error as Error)?.stack || error);
}
await store.closeMcpConnections();
await sleep(200);
const spawned = fs.readFileSync(pidLog, 'utf8').split(/\s+/).filter(Boolean).map(Number);
out.spawned = spawned;
out.leaked = spawned.filter(alive);
fs.writeFileSync(resultFile, JSON.stringify(out));
process.exit(0);
