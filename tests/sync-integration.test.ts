import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';

const canListen = await new Promise<boolean>((resolve, reject) => {
  const script = `const s = require('node:net').createServer(); const fs = require('node:fs'); s.on('error', e => { fs.writeSync(1, JSON.stringify({ code: e.code })); }); s.listen(0, '127.0.0.1', () => s.close(() => fs.writeSync(1, '{}')));`;
  const child = spawn('node', ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += String(chunk); });
  child.on('error', reject);
  child.on('exit', (code) => {
    try {
      if (code !== 0) throw new Error(`listen probe exited ${code}`);
      const result = JSON.parse(output);
      if (!result.code) resolve(true);
      else if (result.code === 'EPERM' || result.code === 'EACCES') resolve(false);
      else throw new Error(`Unexpected listen error: ${result.code}`);
    } catch (error) { reject(error); }
  });
});
const networkTest = canListen ? test : test.skip;
const children: ChildProcess[] = [];
const directories: string[] = [];
const remoteServers: http.Server[] = [];

interface FakeGitHubRemote {
  url: string;
  files: Map<string, string>;
  commits: Set<string>;
  branchHeads: Map<string, string>;
  branches: Set<string>;
  requests: () => number;
}

async function startFakeGitHubRemote(options: { redirect?: string } = {}): Promise<FakeGitHubRemote> {
  const remotePort = await freePort();
  const files = new Map<string, string>();
  const commits = new Set<string>();
  const branches = new Set(['main']);
  const branchHeads = new Map<string, string>([['main', 'a'.repeat(40)]]);
  let requests = 0;
  const remote = http.createServer(async (request, response) => {
    requests++;
    if (options.redirect) { response.writeHead(307, { location: options.redirect }).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(request.url || '/', 'http://localhost');
    if (url.pathname === '/repos/lwpk110/Agent-Toolbox') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ default_branch: 'main' }));
      return;
    }
    if (url.pathname.startsWith('/repos/lwpk110/Agent-Toolbox/git/ref/heads/')) {
      const branch = decodeURIComponent(url.pathname.split('/').pop() || '');
      if (branches.has(branch)) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: { sha: branchHeads.get(branch) || 'a'.repeat(40) } }));
      } else {
        response.writeHead(404).end(JSON.stringify({ message: 'ref not found' }));
      }
      return;
    }
    if (url.pathname === '/repos/lwpk110/Agent-Toolbox/git/refs' && request.method === 'POST') {
      const branch = String(body.ref).replace(/^refs\/heads\//, '');
      branches.add(branch);
      branchHeads.set(branch, String(body.sha || 'a'.repeat(40)));
      response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ ref: body.ref, object: { sha: body.sha } }));
      return;
    }
    const match = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/);
    if (!match) { response.writeHead(404).end(JSON.stringify({ message: 'not found' })); return; }
    const branch = String(url.searchParams.get('ref') || body.branch || '');
    const fileKey = `${decodeURIComponent(match[1])}@${branch}/${match[2].split('/').map(decodeURIComponent).join('/')}`;
    if (request.method === 'GET') {
      const content = files.get(fileKey);
      if (content === undefined) { response.writeHead(404).end(JSON.stringify({ message: 'not found' })); return; }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sha: crypto.createHash('sha1').update(content).digest('hex'), content: Buffer.from(content).toString('base64') }));
      return;
    }
    if (request.method === 'PUT') {
      const content = Buffer.from(String(body.content), 'base64').toString('utf8');
      files.set(fileKey, content);
      const sha = crypto.createHash('sha1').update(`${fileKey}:${content}`).digest('hex');
      commits.add(sha);
      branches.add(branch);
      branchHeads.set(branch, sha);
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ commit: { sha } }));
      return;
    }
    response.writeHead(405).end();
  });
  remoteServers.push(remote);
  await new Promise<void>((resolve) => remote.listen(remotePort, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${remotePort}`, files, commits, branchHeads, branches, requests: () => requests };
}

async function startGateway(options: { baseUrl?: string; allowPrivate?: boolean; redirect?: string; remote?: FakeGitHubRemote; directory?: string } = {}) {
  const directory = options.directory || fs.mkdtempSync(path.join(os.tmpdir(), 'sync-integration-'));
  if (!options.directory) directories.push(directory);
  const port = await freePort();
  const remote = options.remote || await startFakeGitHubRemote({ redirect: options.redirect });
  const stateFile = path.join(directory, 'state.json');
  const lockFile = path.join(directory, 'toolbox.lock.json');
  const url = `http://127.0.0.1:${port}`;
  const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], {
    env: {
      ...process.env,
      PORT: String(port),
      TOOLBOX_DATA_FILE: stateFile,
      TOOLBOX_LOCK_FILE: lockFile,
      TOOLBOX_DEMO_DATA: 'off',
      TOOLBOX_MCP_TOKEN: token,
      TOOLBOX_GITHUB_API_URL: options.baseUrl || remote.url,
      TOOLBOX_GITHUB_ALLOW_PRIVATE: options.allowPrivate === false ? 'false' : 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let logs = '';
  child.stdout?.on('data', (chunk) => { logs += String(chunk); });
  child.stderr?.on('data', (chunk) => { logs += String(chunk); });
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      if ((await authenticatedFetch(`${url}/api/v1/state`)).ok) break;
    } catch { /* Wait for the gateway to listen. */ }
    if (child.exitCode !== null) throw new Error(`Gateway exited: ${logs}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return { url, stateFile, lockFile, directory, files: remote.files, commits: remote.commits, branchHeads: remote.branchHeads, branches: remote.branches, requests: remote.requests };
}

async function freePort() {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      await exited;
    }
  }
  for (const remote of remoteServers.splice(0)) await new Promise<void>((resolve) => remote.close(() => resolve()));
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

networkTest('preflight with demo data hidden only includes visible vault entries', async () => {
  const gateway = await startGateway();
  const visibility = await authenticatedFetch(`${gateway.url}/api/v1/settings/visibility`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ showDemo: false }) });
  expect(visibility.ok).toBe(true);
  const preflightResponse = await authenticatedFetch(`${gateway.url}/api/v1/sync/preflight`);
  const preflight = await preflightResponse.json() as any;
  expect(preflight.data.ready).toBe(true);
  expect(preflight.data.manifestJson).not.toContain('GITHUB_PERSONAL_TOKEN');
});

networkTest('preflight blocks a missing visible Vault reference before any remote content is written', async () => {
  const gateway = await startGateway();
  const request = async (route: string, method: string, body: unknown) => {
    const response = await authenticatedFetch(`${gateway.url}${route}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { response, body: await response.json() as any };
  };
  await request('/api/v1/settings/visibility', 'PUT', { showDemo: false });
  await request('/api/v1/servers', 'POST', {
    name: 'required-sync-vault', protocol: 'http', allowPrivateNetwork: true, commandOrUrl: 'http://127.0.0.1:1',
    env: { API_TOKEN: 'vault://REQUIRED_SYNC_TOKEN' }, secretRef: 'vault://REQUIRED_SYNC_TOKEN', connectOnStart: false,
  });
  const preflight = await authenticatedFetch(`${gateway.url}/api/v1/sync/preflight`).then(response => response.json()) as any;
  expect(preflight.data.ready).toBe(false);
  const pushed = await request('/api/v1/sync/push', 'POST', {});
  expect(pushed.response.status).toBe(409);
  expect(pushed.body.ok).toBe(false);
  expect(pushed.body.error.code).toBe('PREFLIGHT_BLOCKED');
  expect(gateway.files.size).toBe(0);
});

networkTest('push publishes manifest and sync lock and pull applies the remote JSON view', async () => {
  const gateway = await startGateway();
  const request = async (route: string, method: string, body: unknown) => {
    const response = await authenticatedFetch(`${gateway.url}${route}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { response, body: await response.json() as any };
  };
  await request('/api/v1/settings/visibility', 'PUT', { showDemo: false });
  await request('/api/v1/vault/GITHUB_SYNC_PAT', 'PUT', { value: 'ghp_sync_boundary_secret_123', serviceName: 'github-sync' });
  const configured = await request('/api/v1/sync/config', 'PATCH', { repo: 'lwpk110/Agent-Toolbox', branch: 'toolbox-sync' });
  expect(configured.body.ok).toBe(true);

  const pushed = await request('/api/v1/sync/push', 'POST', { commitMessage: 'test sync content' });
  expect(pushed.body.ok).toBe(true);
  expect(typeof pushed.body.commitHash === 'string' && pushed.body.commitHash.length === 40 && /^[a-f0-9]+$/.test(pushed.body.commitHash)).toBe(true);
  expect(gateway.commits.has(pushed.body.commitHash)).toBe(true);
  const manifestPath = 'lwpk110/Agent-Toolbox@toolbox-sync/sync/toolbox.manifest.json';
  const lockPath = 'lwpk110/Agent-Toolbox@toolbox-sync/sync/toolbox.lock.json';
  const manifest = gateway.files.get(manifestPath)!;
  const lock = gateway.files.get(lockPath)!;
  expect(JSON.parse(manifest).gateway.secretRefs).toContain('vault://GITHUB_SYNC_PAT');
  expect(manifest).not.toContain('ghp_sync_boundary_secret_123');
  expect(JSON.parse(lock).schemaVersion).toBe('1.1');

  const pulled = await request('/api/v1/sync/pull', 'POST', {});
  expect(pulled.body.ok).toBe(true);
  expect(JSON.parse(pulled.body.data.preflight.manifestJson)).toEqual(JSON.parse(manifest));
  expect(JSON.parse(pulled.body.data.preflight.lockfileJson)).toEqual(JSON.parse(lock));
});

networkTest('sync rejects metadata and unallowed private API bases before requesting GitHub', async () => {
  for (const options of [{ baseUrl: 'http://169.254.169.254', allowPrivate: true }, { baseUrl: 'https://metadata.google.internal', allowPrivate: true }, { baseUrl: 'https://[fd00:ec2::254]', allowPrivate: true }, { allowPrivate: false }]) {
    const gateway = await startGateway(options);
    await authenticatedFetch(`${gateway.url}/api/v1/settings/visibility`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ showDemo: false }) });
    await authenticatedFetch(`${gateway.url}/api/v1/vault/GITHUB_SYNC_PAT`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: crypto.randomUUID(), serviceName: 'github-sync' }) });
    const response = await authenticatedFetch(`${gateway.url}/api/v1/sync/push`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const result = await response.json() as any;
    expect(response.status).toBe(502);
    expect(result.error.message).toContain('Outbound URL rejected');
    expect(gateway.requests()).toBe(0);
    expect(gateway.files.size).toBe(0);
  }
});

networkTest('sync refuses a redirect from an allowed fake GitHub into another private target', async () => {
  let forbiddenRequests = 0;
  const forbidden = http.createServer((_request, response) => { forbiddenRequests++; response.writeHead(200).end('{}'); });
  remoteServers.push(forbidden);
  await new Promise<void>(resolve => forbidden.listen(0, '127.0.0.1', resolve));
  const forbiddenUrl = `http://127.0.0.1:${(forbidden.address() as net.AddressInfo).port}`;
  const gateway = await startGateway({ redirect: forbiddenUrl });
  await authenticatedFetch(`${gateway.url}/api/v1/vault/GITHUB_SYNC_PAT`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: crypto.randomUUID(), serviceName: 'github-sync' }) });
  const response = await authenticatedFetch(`${gateway.url}/api/v1/sync/pull`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const result = await response.json() as any;
  expect(response.status).toBe(502);
  expect(result.error.message).toContain('Outbound URL rejected');
  expect(gateway.requests()).toBe(1);
  expect(forbiddenRequests).toBe(0);
});

networkTest('Scenario A: cross-machine push from Machine A and pull onto clean Machine B restores servers, hosts, skills, vault placeholders, runtime lock, and persisted state', async () => {
  const repoBaselineLockBefore = fs.readFileSync(path.resolve('toolbox.lock.json'), 'utf8');
  const sharedRemote = await startFakeGitHubRemote();
  const machineA = await startGateway({ remote: sharedRemote });
  const reqA = async (route: string, method: string, body?: unknown) => {
    const response = await authenticatedFetch(`${machineA.url}${route}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { response, body: await response.json() as any };
  };

  await reqA('/api/v1/settings/visibility', 'PUT', { showDemo: false });
  await reqA('/api/v1/vault/GITHUB_SYNC_PAT', 'PUT', { value: 'ghp_machine_a_sync_pat_secret_1234', serviceName: 'GitHub 同步' });
  await reqA('/api/v1/vault/ANALYTICS_API_TOKEN', 'PUT', { value: 'sk-machine-a-analytics-secret-5678', serviceName: 'analytics-mcp' });
  await reqA('/api/v1/vault/STDIO_SEARCH_KEY', 'PUT', { value: 'ghp_machine_a_stdio_secret_9012', serviceName: 'search-stdio' });

  // Configure HTTP server with headers, env, secretRef, pinned tool
  const createdHttp = await reqA('/api/v1/servers', 'POST', {
    name: 'analytics-mcp',
    protocol: 'http',
    commandOrUrl: 'http://127.0.0.1:19991/mcp',
    allowPrivateNetwork: true,
    connectOnStart: false,
    defaultMode: 'pinned',
    initialToolName: 'query_metrics',
    secretRef: 'vault://ANALYTICS_API_TOKEN',
    env: { MODE: 'readonly', ANALYTICS_TOKEN: 'vault://ANALYTICS_API_TOKEN' },
    headers: { Authorization: 'Bearer vault://ANALYTICS_API_TOKEN', 'X-Client': 'toolbox' },
  });
  expect(createdHttp.response.ok).toBe(true);

  // Configure stdio server with args and env
  const createdStdio = await reqA('/api/v1/servers', 'POST', {
    name: 'search-stdio',
    protocol: 'stdio',
    commandOrUrl: 'npx',
    args: ['-y', '@example/search-mcp', '--mode', 'fast'],
    connectOnStart: false,
    defaultMode: 'lazy',
    initialToolName: 'web_search',
    env: { SEARCH_KEY: 'vault://STDIO_SEARCH_KEY', LANG: 'zh-CN' },
  });
  expect(createdStdio.response.ok).toBe(true);

  // Update host scopes on Machine A
  expect((await reqA('/api/v1/hosts/codex/scope', 'PATCH', { scope: 'full' })).response.ok).toBe(true);
  expect((await reqA('/api/v1/hosts/opencode/scope', 'PATCH', { scope: 'min' })).response.ok).toBe(true);

  // Create two skills on Machine A and mount both (one will also exist on Machine B, one will be missing on Machine B)
  const sharedSkillMd = '---\nname: shared-sync-skill\ndescription: Shared skill across machines\nversion: 1.2.0\n---\n# Shared Sync Skill\nUse this skill for cross-machine testing.\n';
  const machineAOnlySkillMd = '---\nname: machine-a-only-skill\ndescription: Only installed on Machine A\nversion: 1.0.0\n---\n# Machine A Only Skill\n';
  expect((await reqA('/api/v1/skills', 'POST', { id: 'shared-sync-skill', skillMarkdown: sharedSkillMd })).response.ok).toBe(true);
  expect((await reqA('/api/v1/skills', 'POST', { id: 'machine-a-only-skill', skillMarkdown: machineAOnlySkillMd })).response.ok).toBe(true);
  expect((await reqA('/api/v1/skills/shared-sync-skill/mount', 'POST', { host: 'Claude Code' })).response.ok).toBe(true);
  expect((await reqA('/api/v1/skills/machine-a-only-skill/mount', 'POST', { host: 'Claude Code' })).response.ok).toBe(true);

  // Push from Machine A
  const pushed = await reqA('/api/v1/sync/push', 'POST', { commitMessage: 'chore(sync): machine A full snapshot' });
  expect(pushed.response.ok).toBe(true);
  expect(pushed.body.ok).toBe(true);
  const pushedCommitHash = pushed.body.commitHash as string;
  expect(/^[a-f0-9]{40}$/.test(pushedCommitHash)).toBe(true);

  const manifestRaw = sharedRemote.files.get('lwpk110/Agent-Toolbox@toolbox-sync/sync/toolbox.manifest.json')!;
  const lockRaw = sharedRemote.files.get('lwpk110/Agent-Toolbox@toolbox-sync/sync/toolbox.lock.json')!;
  expect(manifestRaw).not.toContain('ghp_machine_a_sync_pat_secret_1234');
  expect(manifestRaw).not.toContain('sk-machine-a-analytics-secret-5678');
  expect(manifestRaw).not.toContain('ghp_machine_a_stdio_secret_9012');
  const parsedManifest = JSON.parse(manifestRaw);
  expect(parsedManifest.schemaVersion).toBe('1.1');
  const exportedAnalytics = parsedManifest.servers.find((s: any) => s.id === 'analytics-mcp');
  expect(exportedAnalytics.commandOrUrl).toBe('http://127.0.0.1:19991/mcp');
  expect(exportedAnalytics.headers).toEqual({ Authorization: 'Bearer vault://ANALYTICS_API_TOKEN', 'X-Client': 'toolbox' });
  expect(exportedAnalytics.env).toEqual({ ANALYTICS_TOKEN: 'vault://ANALYTICS_API_TOKEN', MODE: 'readonly' });
  expect(exportedAnalytics.pinnedTools).toContain('analytics_mcp__query_metrics');

  // Inject a valid 64-char sha256 fingerprint into remote lockfile for analytics_mcp__query_metrics to verify runtime lock file update
  const parsedLock = JSON.parse(lockRaw);
  const expectedToolSha256 = 'b'.repeat(64);
  parsedLock.tools['analytics_mcp__query_metrics'] = `sha256:${expectedToolSha256}`;
  sharedRemote.files.set('lwpk110/Agent-Toolbox@toolbox-sync/sync/toolbox.lock.json', JSON.stringify(parsedLock, null, 2));

  // Start clean Machine B connected to the same remote
  const machineB = await startGateway({ remote: sharedRemote });
  const reqB = async (route: string, method: string, body?: unknown) => {
    const response = await authenticatedFetch(`${machineB.url}${route}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { response, body: await response.json() as any };
  };
  await reqB('/api/v1/settings/visibility', 'PUT', { showDemo: false });
  await reqB('/api/v1/vault/GITHUB_SYNC_PAT', 'PUT', { value: 'ghp_machine_b_sync_pat_secret_4321', serviceName: 'GitHub 同步' });
  // Pre-install shared-sync-skill (unmounted) on Machine B; machine-a-only-skill is intentionally missing
  expect((await reqB('/api/v1/skills', 'POST', { id: 'shared-sync-skill', skillMarkdown: sharedSkillMd })).response.ok).toBe(true);

  const pulled = await reqB('/api/v1/sync/pull', 'POST', {});
  expect(pulled.response.ok).toBe(true);
  expect(pulled.body.ok).toBe(true);
  expect(pulled.body.summary.serversCreated).toBe(2);
  expect(pulled.body.summary.hostsUpdated).toBeGreaterThan(1);
  expect(pulled.body.summary.skillsMounted).toBe(1);
  expect(pulled.body.summary.missingSkills).toContain('machine-a-only-skill');
  expect(pulled.body.summary.vaultRefsAdded).toBeGreaterThan(1);
  expect(pulled.body.summary.commitHash).toBe(pushedCommitHash);

  const snapB = pulled.body.data;
  // Assert servers restored
  const restoredHttp = snapB.servers.find((s: any) => s.id === 'analytics-mcp');
  expect(restoredHttp).toBeDefined();
  expect(restoredHttp.protocol).toBe('http');
  expect(restoredHttp.commandOrUrl).toBe('http://127.0.0.1:19991/mcp');
  expect(restoredHttp.allowPrivateNetwork).toBe(true);
  expect(restoredHttp.connectOnStart).toBe(false);
  expect(restoredHttp.secretRef).toBe('vault://ANALYTICS_API_TOKEN');
  expect(restoredHttp.env).toEqual({ ANALYTICS_TOKEN: 'vault://ANALYTICS_API_TOKEN', MODE: 'readonly' });
  expect(restoredHttp.headers).toEqual({ Authorization: 'Bearer vault://ANALYTICS_API_TOKEN', 'X-Client': 'toolbox' });
  const restoredHttpTool = restoredHttp.tools.find((t: any) => t.name === 'analytics_mcp__query_metrics');
  expect(restoredHttpTool?.mode).toBe('pinned');
  expect(restoredHttpTool?.lockedFingerprint).toBe(expectedToolSha256);

  const restoredStdio = snapB.servers.find((s: any) => s.id === 'search-stdio');
  expect(restoredStdio).toBeDefined();
  expect(restoredStdio.protocol).toBe('stdio');
  expect(restoredStdio.commandOrUrl).toBe('npx');
  expect(restoredStdio.args).toEqual(['-y', '@example/search-mcp', '--mode', 'fast']);
  expect(restoredStdio.env).toEqual({ LANG: 'zh-CN', SEARCH_KEY: 'vault://STDIO_SEARCH_KEY' });

  // Assert hosts restored
  expect(snapB.hosts.find((h: any) => h.id === 'codex')?.scope).toBe('full');
  expect(snapB.hosts.find((h: any) => h.id === 'opencode')?.scope).toBe('min');

  // Assert skills reconciled (mounted locally, missing skill handled gracefully)
  expect(snapB.skills.find((s: any) => s.id === 'shared-sync-skill')?.mounted).toBe(true);

  // Assert vault placeholders created without plaintext leaks
  const analyticsVault = snapB.vault.find((v: any) => v.key === 'ANALYTICS_API_TOKEN');
  const stdioVault = snapB.vault.find((v: any) => v.key === 'STDIO_SEARCH_KEY');
  const syncVault = snapB.vault.find((v: any) => v.key === 'GITHUB_SYNC_PAT');
  expect(analyticsVault).toBeDefined();
  expect(analyticsVault.configured).toBe(false);
  expect(analyticsVault.maskedValue).toBe('');
  expect(stdioVault).toBeDefined();
  expect(stdioVault.configured).toBe(false);
  expect(syncVault.configured).toBe(true);

  // Assert sync metadata & commitHash updated
  expect(snapB.sync.commitHash).toBe(pushedCommitHash);
  expect(snapB.sync.pushed).toBe(true);
  expect(snapB.sync.ahead).toBe(0);
  expect(typeof snapB.sync.lastSyncedAt).toBe('string');

  // Assert runtime lock file updated AND repo root baseline toolbox.lock.json untouched (ADR-011)
  const runtimeLockOnDisk = JSON.parse(fs.readFileSync(machineB.lockFile, 'utf8'));
  expect(runtimeLockOnDisk.servers['analytics-mcp']?.tools?.['query_metrics']).toBe(expectedToolSha256);
  expect(fs.readFileSync(path.resolve('toolbox.lock.json'), 'utf8')).toBe(repoBaselineLockBefore);

  // Assert persisted state.json on Machine B contains the reconciled servers, hosts, skills, vaultEntries, and sync.commitHash
  const persistedStateB = JSON.parse(fs.readFileSync(machineB.stateFile, 'utf8'));
  expect(persistedStateB.servers.some((s: any) => s.id === 'analytics-mcp')).toBe(true);
  expect(persistedStateB.servers.some((s: any) => s.id === 'search-stdio')).toBe(true);
  expect(persistedStateB.hosts.find((h: any) => h.id === 'codex')?.scope).toBe('full');
  expect(persistedStateB.skills.find((s: any) => s.id === 'shared-sync-skill')?.mounted).toBe(true);
  expect(persistedStateB.vaultEntries.some((v: any) => v.key === 'ANALYTICS_API_TOKEN')).toBe(true);
  expect(persistedStateB.sync.commitHash).toBe(pushedCommitHash);

  // Restart Machine B from the same data/lock directory and verify restored state survives restart
  const machineBRestarted = await startGateway({ remote: sharedRemote, directory: machineB.directory });
  const restartedState = await authenticatedFetch(`${machineBRestarted.url}/api/v1/state`).then((r) => r.json()) as any;
  expect(restartedState.data.servers.some((s: any) => s.id === 'analytics-mcp')).toBe(true);
  expect(restartedState.data.servers.some((s: any) => s.id === 'search-stdio')).toBe(true);
  expect(restartedState.data.hosts.find((h: any) => h.id === 'codex')?.scope).toBe('full');
  expect(restartedState.data.skills.find((s: any) => s.id === 'shared-sync-skill')?.mounted).toBe(true);
  expect(restartedState.data.vault.some((v: any) => v.key === 'ANALYTICS_API_TOKEN' && v.configured === false)).toBe(true);
  expect(restartedState.data.sync.commitHash).toBe(pushedCommitHash);
});

networkTest('Scenario B: repeated pull is idempotent and never overwrites local Vault secrets', async () => {
  const sharedRemote = await startFakeGitHubRemote();
  const machineA = await startGateway({ remote: sharedRemote });
  const req = (baseUrl: string) => async (route: string, method: string, body?: unknown) => {
    const response = await authenticatedFetch(`${baseUrl}${route}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { response, body: await response.json() as any };
  };
  const reqA = req(machineA.url);
  await reqA('/api/v1/settings/visibility', 'PUT', { showDemo: false });
  await reqA('/api/v1/vault/GITHUB_SYNC_PAT', 'PUT', { value: 'ghp_idempotent_a_pat_123456', serviceName: 'GitHub 同步' });
  await reqA('/api/v1/vault/SHARED_SVC_TOKEN', 'PUT', { value: 'machine-a-secret-value-1111', serviceName: 'shared-svc' });
  await reqA('/api/v1/servers', 'POST', {
    name: 'shared-svc',
    protocol: 'http',
    commandOrUrl: 'http://127.0.0.1:19992/mcp',
    allowPrivateNetwork: true,
    connectOnStart: false,
    defaultMode: 'pinned',
    secretRef: 'vault://SHARED_SVC_TOKEN',
  });
  expect((await reqA('/api/v1/sync/push', 'POST', {})).body.ok).toBe(true);

  const machineB = await startGateway({ remote: sharedRemote });
  const reqB = req(machineB.url);
  await reqB('/api/v1/settings/visibility', 'PUT', { showDemo: false });
  await reqB('/api/v1/vault/GITHUB_SYNC_PAT', 'PUT', { value: 'ghp_idempotent_b_pat_654321', serviceName: 'GitHub 同步' });
  await reqB('/api/v1/vault/SHARED_SVC_TOKEN', 'PUT', { value: 'local-machine-b-secret-9999', serviceName: 'shared-svc' });

  const stateBefore = (await reqB('/api/v1/state', 'GET')).body.data;
  const maskedBefore = stateBefore.vault.find((v: any) => v.key === 'SHARED_SVC_TOKEN')?.maskedValue;
  expect(maskedBefore).toBe('loca****9999');

  const firstPull = await reqB('/api/v1/sync/pull', 'POST', {});
  expect(firstPull.body.ok).toBe(true);
  expect(firstPull.body.summary.serversCreated).toBe(1);
  expect(firstPull.body.summary.vaultRefsPreserved).toBeGreaterThan(1);

  const secondPull = await reqB('/api/v1/sync/pull', 'POST', {});
  expect(secondPull.body.ok).toBe(true);
  expect(secondPull.body.summary.serversCreated).toBe(0);
  expect(secondPull.body.summary.serversUpdated).toBeGreaterThan(0);
  expect(secondPull.body.summary.vaultRefsAdded).toBe(0);

  const finalState = secondPull.body.data;
  expect(finalState.servers.filter((s: any) => s.id === 'shared-svc').length).toBe(1);
  const vaultAfter = finalState.vault.find((v: any) => v.key === 'SHARED_SVC_TOKEN');
  expect(vaultAfter.configured).toBe(true);
  expect(vaultAfter.maskedValue).toBe(maskedBefore);
});

networkTest('Scenario C: backward-compatible pull of legacy slim 1.0 manifest updates pinnedTools without clobbering existing server config', async () => {
  const sharedRemote = await startFakeGitHubRemote();
  const legacySha = 'c'.repeat(40);
  sharedRemote.branches.add('toolbox-sync');
  sharedRemote.branchHeads.set('toolbox-sync', legacySha);
  sharedRemote.files.set(
    'lwpk110/Agent-Toolbox@toolbox-sync/sync/toolbox.manifest.json',
    JSON.stringify({
      schemaVersion: '1.0',
      gateway: {
        exposureStrategy: 'hybrid-lazy',
        secretRefs: ['vault://GITHUB_SYNC_PAT', 'vault://LEGACY_EXTRA_KEY'],
      },
      hosts: { codex: { scope: 'min' } },
      mountedSkills: [],
      servers: [
        { id: 'existing-local', protocol: 'http', pinnedTools: [] },
        { id: 'missing-slim-only', protocol: 'stdio', pinnedTools: ['missing_slim_only__ping'] },
      ],
    }, null, 2)
  );
  sharedRemote.files.set(
    'lwpk110/Agent-Toolbox@toolbox-sync/sync/toolbox.lock.json',
    JSON.stringify({ schemaVersion: '1.1', tools: {}, skills: {} }, null, 2)
  );

  const machineB = await startGateway({ remote: sharedRemote });
  const reqB = async (route: string, method: string, body?: unknown) => {
    const response = await authenticatedFetch(`${machineB.url}${route}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { response, body: await response.json() as any };
  };
  await reqB('/api/v1/settings/visibility', 'PUT', { showDemo: false });
  await reqB('/api/v1/vault/GITHUB_SYNC_PAT', 'PUT', { value: 'ghp_legacy_pull_pat_123456', serviceName: 'GitHub 同步' });
  await reqB('/api/v1/servers', 'POST', {
    name: 'existing-local',
    protocol: 'http',
    commandOrUrl: 'http://127.0.0.1:19993/mcp',
    allowPrivateNetwork: true,
    connectOnStart: false,
    defaultMode: 'pinned',
    initialToolName: 'inspect',
    headers: { 'X-Keep': 'preserve-me' },
  });

  const pulled = await reqB('/api/v1/sync/pull', 'POST', {});
  expect(pulled.response.ok).toBe(true);
  expect(pulled.body.ok).toBe(true);
  expect(pulled.body.summary.serversUpdated).toBe(1);
  expect(pulled.body.summary.serversSkipped).toBe(1);
  expect(pulled.body.summary.commitHash).toBe(legacySha);

  const server = pulled.body.data.servers.find((s: any) => s.id === 'existing-local');
  expect(server.commandOrUrl).toBe('http://127.0.0.1:19993/mcp');
  expect(server.headers).toEqual({ 'X-Keep': 'preserve-me' });
  // pinnedTools was [] in legacy manifest -> tool flipped from pinned to lazy
  expect(server.tools[0].mode).toBe('lazy');
  // Missing slim-only server was skipped gracefully
  expect(pulled.body.data.servers.some((s: any) => s.id === 'missing-slim-only')).toBe(false);
  // Host and extra Vault ref were still applied
  expect(pulled.body.data.hosts.find((h: any) => h.id === 'codex')?.scope).toBe('min');
  expect(pulled.body.data.vault.some((v: any) => v.key === 'LEGACY_EXTRA_KEY' && v.configured === false)).toBe(true);
});

networkTest('Scenario D: pull rejects remote manifest containing plaintext sensitive credentials without mutating local state', async () => {
  const sharedRemote = await startFakeGitHubRemote();
  sharedRemote.branches.add('toolbox-sync');
  sharedRemote.files.set(
    'lwpk110/Agent-Toolbox@toolbox-sync/sync/toolbox.manifest.json',
    JSON.stringify({
      schemaVersion: '1.1',
      gateway: { exposureStrategy: 'hybrid-lazy', secretRefs: [] },
      hosts: { codex: { scope: 'full' } },
      mountedSkills: [],
      servers: [
        {
          id: 'leaked-svc',
          protocol: 'http',
          commandOrUrl: 'http://127.0.0.1:19994/mcp',
          allowPrivateNetwork: true,
          env: { API_TOKEN: 'raw_plaintext_secret_value_123456' },
          pinnedTools: [],
        },
      ],
    }, null, 2)
  );
  sharedRemote.files.set(
    'lwpk110/Agent-Toolbox@toolbox-sync/sync/toolbox.lock.json',
    JSON.stringify({ schemaVersion: '1.1', tools: {}, skills: {} }, null, 2)
  );

  const machineB = await startGateway({ remote: sharedRemote });
  await authenticatedFetch(`${machineB.url}/api/v1/vault/GITHUB_SYNC_PAT`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'ghp_reject_plaintext_pat_1234', serviceName: 'GitHub 同步' }),
  });

  const pulled = await authenticatedFetch(`${machineB.url}/api/v1/sync/pull`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(pulled.status).toBe(502);
  const body = await pulled.json() as any;
  expect(body.error.message).toContain('plaintext credentials');

  const stateAfter = await authenticatedFetch(`${machineB.url}/api/v1/state`).then((r) => r.json()) as any;
  expect(stateAfter.data.servers.some((s: any) => s.id === 'leaked-svc')).toBe(false);
});

const token = crypto.randomUUID();

// Keep real HTTP requests; management calls share the test gateway's local token.
function authenticatedFetch(input: string | URL | Request, options?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!url.pathname.startsWith('/api/v1/')) return fetch(input, options);
  const headers = new Headers(options?.headers);
  for (const [name, value] of Object.entries({ Authorization: `Bearer ${token}` })) headers.set(name, value);
  return fetch(input, { ...options, headers });
}
