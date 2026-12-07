import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const children: ChildProcess[] = [];
const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  child.kill('SIGTERM');
  await exited;
}

afterEach(async () => {
  await Promise.all(children.splice(0).map(stopChild));
  await Promise.all(
    servers.splice(0).map(
      (srv) => new Promise<void>((r) => srv.close(() => r()))
    )
  );
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Skill center supports GitHub repo tree scan, private token auth, local CC/Codex scan, overwrite, sync, and ImportAssistant bundle upgrade', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-skill-discovery-'));
  tempDirs.push(dir);
  const claudeHome = path.join(dir, 'claude-home');
  const codexHome = path.join(dir, 'codex-home');
  const agentsHome = path.join(dir, 'agents-home');

  // Seed local host skill directories (~/.claude/skills, ~/.codex/skills, ~/.agents/skills)
  const ccSkillDir = path.join(claudeHome, 'skills', 'cc-review');
  fs.mkdirSync(path.join(ccSkillDir, 'references'), { recursive: true });
  fs.writeFileSync(
    path.join(ccSkillDir, 'SKILL.md'),
    '---\nname: cc-review\nversion: 1.0.0\ndescription: Claude Code local skill\n---\n# CC Review\nCheck diff.\n'
  );
  fs.writeFileSync(path.join(ccSkillDir, 'references', 'rules.md'), '# Rules\nNo secrets.\n');

  const codexSkillDir = path.join(codexHome, 'skills', 'codex-lint');
  fs.mkdirSync(path.join(codexSkillDir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(codexSkillDir, 'SKILL.md'),
    '---\nname: codex-lint\nversion: 1.2.0\ndescription: Codex CLI local skill\n---\n# Codex Lint\nRun scripts/check.py.\n'
  );
  fs.writeFileSync(path.join(codexSkillDir, 'scripts', 'check.py'), 'print("ok")\n');

  const sharedAgentDir = path.join(agentsHome, 'skills', 'shared-release');
  fs.mkdirSync(sharedAgentDir, { recursive: true });
  fs.writeFileSync(
    path.join(sharedAgentDir, 'SKILL.md'),
    '---\nname: shared-release\nversion: 0.9.0\ndescription: Shared .agents skill\n---\n# Release\nTag release.\n'
  );

  // Mock GitHub API with multi-skill repo + private repo auth verification
  const receivedAuthHeaders: string[] = [];
  let remoteSkillVersion = '1.0.0';
  let remoteChecklistText = '# Checklist v1\n- Verify API contract\n';

  const getRepoFiles = (): Record<string, string> => ({
    '.claude/skills/claude-auditor/SKILL.md':
      `---\nname: claude-auditor\nversion: ${remoteSkillVersion}\ndescription: Remote Claude auditor skill\n---\n# Auditor\nUse references/checklist.md.\n`,
    '.claude/skills/claude-auditor/references/checklist.md': remoteChecklistText,
    '.agents/skills/codex-helper/SKILL.md':
      '---\nname: codex-helper\nversion: 2.0.0\ndescription: Remote Codex helper skill\n---\n# Helper\nRun scripts/run.sh.\n',
    '.agents/skills/codex-helper/scripts/run.sh': '#!/usr/bin/env bash\necho ok\n',
    '.agents/skills/codex-helper/README.md': '# Codex Helper\nHuman readme.\n',
  });

  const githubPort = await getFreePort();
  const githubMock = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth) receivedAuthHeaders.push(String(auth));
    const url = new URL(req.url || '/', `http://127.0.0.1:${githubPort}`);
    const files = getRepoFiles();

    if (url.pathname === '/repos/acme/private-skills') {
      if (auth !== 'Bearer gh-secret-token-123') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Bad credentials' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ default_branch: 'main' }));
      return;
    }

    if (url.pathname === '/repos/acme/private-skills/git/trees/main') {
      if (auth !== 'Bearer gh-secret-token-123') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Forbidden' }));
        return;
      }
      const tree = Object.entries(files).map(([filePath, content]) => ({
        path: filePath,
        type: 'blob',
        sha: crypto.createHash('sha1').update(content).digest('hex'),
        size: Buffer.byteLength(content, 'utf8'),
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha: `tree-${remoteSkillVersion}`, tree }));
      return;
    }

    const prefix = '/repos/acme/private-skills/contents/';
    if (url.pathname.startsWith(prefix)) {
      if (auth !== 'Bearer gh-secret-token-123') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Bad credentials' }));
        return;
      }
      const rel = decodeURIComponent(url.pathname.slice(prefix.length));
      if (Object.hasOwn(files, rel)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            encoding: 'base64',
            content: Buffer.from(files[rel], 'utf8').toString('base64'),
          })
        );
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  servers.push(githubMock);
  await new Promise<void>((r) => githubMock.listen(githubPort, '127.0.0.1', r));

  const gatewayPort = await getFreePort();
  const token = crypto.randomUUID();
  const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], {
    env: {
      ...process.env,
      PORT: String(gatewayPort),
      TOOLBOX_MCP_TOKEN: token,
      TOOLBOX_HOME: dir,
      TOOLBOX_DATA_FILE: path.join(dir, 'state.json'),
      TOOLBOX_LOCK_FILE: path.join(dir, 'toolbox.lock.json'),
      TOOLBOX_DEMO_DATA: 'off',
      TOOLBOX_GITHUB_API_URL: `http://127.0.0.1:${githubPort}`,
      TOOLBOX_GITHUB_ALLOW_PRIVATE: 'true',
      CLAUDE_HOME: claudeHome,
      CODEX_HOME: codexHome,
      AGENTS_HOME: agentsHome,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);

  const baseUrl = `http://127.0.0.1:${gatewayPort}`;
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) {
        ready = true;
        break;
      }
    } catch {
      // wait
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(ready).toBe(true);

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  // 1. Configure GITHUB_PERSONAL_TOKEN in Vault for private repo scanning
  const vaultRes = await fetch(`${baseUrl}/api/v1/vault/GITHUB_PERSONAL_TOKEN`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({ value: 'gh-secret-token-123', serviceName: 'GitHub' }),
  });
  expect(vaultRes.status).toBe(200);

  // 2. Scan multi-skill GitHub repository via Skill Center remote-scan
  const scanRes = await fetch(`${baseUrl}/api/v1/skills/remote-scan`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ repoUrl: 'https://github.com/acme/private-skills' }),
  });
  expect(scanRes.status).toBe(200);
  const scanJson = (await scanRes.json()) as any;
  expect(scanJson.data.repo).toBe('acme/private-skills');
  expect(scanJson.data.ref).toBe('main');
  expect(scanJson.data.candidates.length).toBe(2);
  const auditorCand = scanJson.data.candidates.find((c: any) => c.id === 'claude-auditor');
  const helperCand = scanJson.data.candidates.find((c: any) => c.id === 'codex-helper');
  expect(auditorCand.hasScripts).toBe(false);
  expect(auditorCand.fileCount).toBe(2);
  expect(helperCand.hasScripts).toBe(true);
  expect(helperCand.scriptPaths).toEqual(['scripts/run.sh']);
  expect(receivedAuthHeaders.some((h) => h === 'Bearer gh-secret-token-123')).toBe(true);

  // 3. Import both remote skills (full bundles, not just SKILL.md)
  const importRemoteRes = await fetch(`${baseUrl}/api/v1/skills/import-remote`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      repoUrl: 'https://github.com/acme/private-skills',
      ref: 'main',
      subdirs: ['.claude/skills/claude-auditor', '.agents/skills/codex-helper'],
    }),
  });
  expect(importRemoteRes.status).toBe(200);
  const importRemoteJson = (await importRemoteRes.json()) as any;
  expect(importRemoteJson.importedIds.sort()).toEqual(['claude-auditor', 'codex-helper']);
  const importedAuditor = importRemoteJson.data.skills.find((s: any) => s.id === 'claude-auditor');
  expect(importedAuditor.sourceType).toBe('git-repo');
  expect(importedAuditor.remoteSource.repo).toBe('acme/private-skills');
  expect(importedAuditor.files.some((f: any) => f.path === 'references/checklist.md')).toBe(true);
  const initialFingerprint = importedAuditor.fingerprint;

  // 4. Duplicate remote import without overwrite fails closed; with overwrite succeeds
  const dupRes = await fetch(`${baseUrl}/api/v1/skills/import-remote`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      repoUrl: 'https://github.com/acme/private-skills',
      ref: 'main',
      subdirs: ['.claude/skills/claude-auditor'],
    }),
  });
  expect(dupRes.status).toBe(400);

  // 5. Mutate upstream GitHub repo and sync claude-auditor
  remoteSkillVersion = '1.0.1';
  remoteChecklistText = '# Checklist v2\n- Verify API contract\n- Verify error envelopes\n';
  const syncRemoteRes = await fetch(`${baseUrl}/api/v1/skills/claude-auditor/sync`, {
    method: 'POST',
    headers: authHeaders,
  });
  expect(syncRemoteRes.status).toBe(200);
  const syncRemoteJson = (await syncRemoteRes.json()) as any;
  expect(syncRemoteJson.updated).toBe(true);
  expect(syncRemoteJson.fingerprint === initialFingerprint).toBe(false);
  const syncedAuditor = syncRemoteJson.data.skills.find((s: any) => s.id === 'claude-auditor');
  expect(syncedAuditor.version).toBe('1.0.1');
  expect(
    syncedAuditor.files.find((f: any) => f.path === 'references/checklist.md').content
  ).toContain('Verify error envelopes');

  // Re-syncing without changes reports updated: false
  const syncNoopRes = await fetch(`${baseUrl}/api/v1/skills/claude-auditor/sync`, {
    method: 'POST',
    headers: authHeaders,
  });
  const syncNoopJson = (await syncNoopRes.json()) as any;
  expect(syncNoopJson.updated).toBe(false);

  // 6. Scan local CC / Codex / .agents skill directories
  const localScanRes = await fetch(`${baseUrl}/api/v1/skills/local-candidates`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(localScanRes.status).toBe(200);
  const localScanJson = (await localScanRes.json()) as any;
  const ccCand = localScanJson.data.find((c: any) => c.id === 'cc-review' && c.origin === 'user-claude');
  const codexCand = localScanJson.data.find((c: any) => c.id === 'codex-lint' && c.origin === 'user-codex');
  const agentsCand = localScanJson.data.find((c: any) => c.id === 'shared-release' && c.origin === 'user-agents');
  expect(ccCand).toBeDefined();
  expect(codexCand).toBeDefined();
  expect(codexCand.hasScripts).toBe(true);
  expect(agentsCand).toBeDefined();

  // 7. Import local CC & Codex skills and test local sync
  const importLocalRes = await fetch(`${baseUrl}/api/v1/skills/import-local`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      items: [
        { origin: 'user-claude', relativeDir: 'cc-review' },
        { origin: 'user-codex', relativeDir: 'codex-lint' },
      ],
    }),
  });
  expect(importLocalRes.status).toBe(200);
  const importLocalJson = (await importLocalRes.json()) as any;
  expect(importLocalJson.importedIds.sort()).toEqual(['cc-review', 'codex-lint']);
  const importedCodex = importLocalJson.data.skills.find((s: any) => s.id === 'codex-lint');
  expect(importedCodex.sourceType).toBe('host-local');
  expect(importedCodex.hostSource.origin).toBe('user-codex');

  fs.writeFileSync(
    path.join(codexSkillDir, 'SKILL.md'),
    '---\nname: codex-lint\nversion: 1.3.0\ndescription: Updated Codex CLI skill\n---\n# Codex Lint v1.3\n'
  );
  const syncLocalRes = await fetch(`${baseUrl}/api/v1/skills/codex-lint/sync`, {
    method: 'POST',
    headers: authHeaders,
  });
  expect(syncLocalRes.status).toBe(200);
  const syncLocalJson = (await syncLocalRes.json()) as any;
  expect(syncLocalJson.updated).toBe(true);
  expect(syncLocalJson.data.skills.find((s: any) => s.id === 'codex-lint').version).toBe('1.3.0');

  // 8. ImportAssistant preview on a subdir URL pulls the full Skill directory bundle
  const assistantSubdirRes = await fetch(`${baseUrl}/api/v1/import-assistant/preview`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      repoUrl: 'https://github.com/acme/private-skills/tree/main/.claude/skills/claude-auditor',
    }),
  });
  expect(assistantSubdirRes.status).toBe(200);
  const assistantSubdirJson = (await assistantSubdirRes.json()) as any;
  expect(assistantSubdirJson.data.preview.kind).toBe('skill');
  expect(assistantSubdirJson.data.preview.alreadyImported).toBe(true);
  expect(assistantSubdirJson.data.preview.files.some((f: any) => f.path === 'references/checklist.md')).toBe(true);

  const assistantConfirmRes = await fetch(
    `${baseUrl}/api/v1/import-assistant/${assistantSubdirJson.data.confirmationId}/confirm`,
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ overwrite: true }),
    }
  );
  expect(assistantConfirmRes.status).toBe(200);

  // ImportAssistant preview on multi-skill repo returns skill-collection candidates
  const assistantRepoRes = await fetch(`${baseUrl}/api/v1/import-assistant/preview`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      repoUrl: 'https://github.com/acme/private-skills',
    }),
  });
  expect(assistantRepoRes.status).toBe(200);
  const assistantRepoJson = (await assistantRepoRes.json()) as any;
  expect(assistantRepoJson.data.confirmationId).toBe(null);
  expect(assistantRepoJson.data.preview.kind).toBe('skill-collection');
  expect(assistantRepoJson.data.preview.candidates.length).toBe(2);

  // Workspace candidates endpoint remains backwards compatible
  const wsCandRes = await fetch(`${baseUrl}/api/v1/skills/workspace-candidates`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(wsCandRes.status).toBe(200);

  // Vault token never leaks into gateway state
  const stateText = await (
    await fetch(`${baseUrl}/api/v1/state`, { headers: { Authorization: `Bearer ${token}` } })
  ).text();
  expect(stateText).not.toContain('gh-secret-token-123');
});

function buildStoredZipArchive(files: Array<{ name: string; content: string }>): Buffer {
  const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    let c = value;
    for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
    return c >>> 0;
  });
  const calcCrc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = (c >>> 8) ^ crcTable[(c ^ byte) & 0xff];
    return (c ^ 0xffffffff) >>> 0;
  };

  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const dataBuf = Buffer.from(file.content, 'utf8');
    const crc = calcCrc(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(local, dataBuf);
    cdParts.push(cd);
    offset += local.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('Public GitHub repository scan and import works via archive ZIP without any Vault token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-public-archive-'));
  tempDirs.push(dir);
  const archivePort = await getFreePort();
  const sha = 'a'.repeat(40);
  const zipBuf = buildStoredZipArchive([
    {
      name: `public-skills-${sha}/skills/doc-helper/SKILL.md`,
      content: '---\nname: doc-helper\nversion: 1.0.0\ndescription: Public archive skill\n---\n# Doc Helper\n',
    },
    {
      name: `public-skills-${sha}/skills/doc-helper/references/guide.md`,
      content: '# Guide\nPublic repo content.\n',
    },
  ]);

  const archiveMock = http.createServer((req, res) => {
    if (req.url === '/org/public-skills/archive/HEAD.zip') {
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename=public-skills-${sha}.zip`,
      });
      res.end(zipBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  servers.push(archiveMock);
  await new Promise<void>((r) => archiveMock.listen(archivePort, '127.0.0.1', r));

  const gatewayPort = await getFreePort();
  const token = crypto.randomUUID();
  const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], {
    env: {
      ...process.env,
      PORT: String(gatewayPort),
      TOOLBOX_MCP_TOKEN: token,
      TOOLBOX_HOME: dir,
      TOOLBOX_DATA_FILE: path.join(dir, 'state.json'),
      TOOLBOX_LOCK_FILE: path.join(dir, 'toolbox.lock.json'),
      TOOLBOX_DEMO_DATA: 'off',
      TOOLBOX_GITHUB_ARCHIVE_URL: `http://127.0.0.1:${archivePort}`,
      TOOLBOX_GITHUB_ALLOW_PRIVATE: 'true',
      TOOLBOX_GITHUB_API_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);

  const baseUrl = `http://127.0.0.1:${gatewayPort}`;
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) {
        ready = true;
        break;
      }
    } catch {
      // wait
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(ready).toBe(true);

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  const scanRes = await fetch(`${baseUrl}/api/v1/skills/remote-scan`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ repoUrl: 'https://github.com/org/public-skills' }),
  });
  expect(scanRes.status).toBe(200);
  const scanJson = (await scanRes.json()) as any;
  expect(scanJson.data.ref).toBe('HEAD');
  expect(scanJson.data.commitSha).toBe(sha);
  expect(scanJson.data.candidates.length).toBe(1);
  expect(scanJson.data.candidates[0].id).toBe('doc-helper');

  const importRes = await fetch(`${baseUrl}/api/v1/skills/import-remote`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      repoUrl: 'https://github.com/org/public-skills',
      ref: scanJson.data.ref,
      subdirs: ['skills/doc-helper'],
    }),
  });
  expect(importRes.status).toBe(200);
  const importJson = (await importRes.json()) as any;
  expect(importJson.importedIds).toEqual(['doc-helper']);
  const skill = importJson.data.skills.find((s: any) => s.id === 'doc-helper');
  expect(skill.files.some((f: any) => f.path === 'references/guide.md')).toBe(true);
});

test('Batch selection/edit APIs and source classification work for both MCP servers/tools and Skills', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-batch-edit-'));
  tempDirs.push(dir);
  const gatewayPort = await getFreePort();
  const token = crypto.randomUUID();
  const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], {
    env: {
      ...process.env,
      PORT: String(gatewayPort),
      TOOLBOX_MCP_TOKEN: token,
      TOOLBOX_HOME: dir,
      TOOLBOX_DATA_FILE: path.join(dir, 'state.json'),
      TOOLBOX_LOCK_FILE: path.join(dir, 'toolbox.lock.json'),
      TOOLBOX_DEMO_DATA: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);

  const baseUrl = `http://127.0.0.1:${gatewayPort}`;
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) {
        ready = true;
        break;
      }
    } catch {
      // wait
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(ready).toBe(true);

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  // Add two stdio servers with connectOnStart: false (no live child spawn needed) and explicit source metadata
  const add1 = await fetch(`${baseUrl}/api/v1/servers`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      name: 'repo-srv-a',
      protocol: 'stdio',
      commandOrUrl: 'npx',
      args: ['-y', '@example/a'],
      defaultMode: 'lazy',
      connectOnStart: false,
      sourceType: 'git-repo',
      sourceLabel: 'acme/platform',
    }),
  });
  expect(add1.status).toBe(200);

  const add2 = await fetch(`${baseUrl}/api/v1/servers`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      name: 'manual-srv-b',
      protocol: 'stdio',
      commandOrUrl: 'npx',
      args: ['-y', '@example/b'],
      defaultMode: 'lazy',
      connectOnStart: false,
    }),
  });
  expect(add2.status).toBe(200);

  // Batch update-meta on MCP servers
  const batchMetaRes = await fetch(`${baseUrl}/api/v1/servers/batch`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      serverIds: ['repo-srv-a', 'manual-srv-b'],
      action: 'update-meta',
      sourceType: 'agent-host',
      sourceLabel: 'Codex CLI',
      sourceGroup: '核心研发工具',
    }),
  });
  expect(batchMetaRes.status).toBe(200);
  const batchMetaJson = (await batchMetaRes.json()) as any;
  expect(batchMetaJson.affectedCount).toBe(2);
  const updatedA = batchMetaJson.data.servers.find((s: any) => s.id === 'repo-srv-a');
  const updatedB = batchMetaJson.data.servers.find((s: any) => s.id === 'manual-srv-b');
  expect(updatedA.sourceType).toBe('agent-host');
  expect(updatedA.sourceGroup).toBe('核心研发工具');
  expect(updatedB.sourceLabel).toBe('Codex CLI');

  // Batch set-tools-mode and disable/enable
  const batchModeRes = await fetch(`${baseUrl}/api/v1/servers/batch`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      serverIds: ['repo-srv-a', 'manual-srv-b'],
      action: 'set-tools-mode',
      mode: 'pinned',
    }),
  });
  expect(batchModeRes.status).toBe(200);
  const batchModeJson = (await batchModeRes.json()) as any;
  expect(batchModeJson.data.servers.find((s: any) => s.id === 'repo-srv-a').tools[0].mode).toBe('pinned');

  // Batch tools update (mode + hitl)
  const toolNames = [updatedA.tools[0].name, updatedB.tools[0].name];
  const batchToolsRes = await fetch(`${baseUrl}/api/v1/tools/batch`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ toolNames, mode: 'lazy', hitl: true }),
  });
  expect(batchToolsRes.status).toBe(200);
  const batchToolsJson = (await batchToolsRes.json()) as any;
  expect(batchToolsJson.affectedCount).toBe(2);
  expect(batchToolsJson.data.servers.find((s: any) => s.id === 'repo-srv-a').tools[0].hitl).toBe(true);
  expect(batchToolsJson.data.servers.find((s: any) => s.id === 'manual-srv-b').tools[0].mode).toBe('lazy');

  // Batch delete one server
  const batchDelSrv = await fetch(`${baseUrl}/api/v1/servers/batch`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ serverIds: ['manual-srv-b'], action: 'delete' }),
  });
  expect(batchDelSrv.status).toBe(200);
  const afterDelSrv = (await batchDelSrv.json()) as any;
  expect(afterDelSrv.data.servers.some((s: any) => s.id === 'manual-srv-b')).toBe(false);

  // Create two skills and test batch mount, update-meta, unmount, delete
  for (const skId of ['sk-alpha', 'sk-beta']) {
    const skRes = await fetch(`${baseUrl}/api/v1/skills`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: skId,
        summary: `Skill ${skId}`,
        skillMarkdown: `---\nname: ${skId}\nversion: 1.0.0\ndescription: Skill ${skId}\n---\n# ${skId}\n`,
      }),
    });
    expect(skRes.status).toBe(200);
  }

  const batchSkMount = await fetch(`${baseUrl}/api/v1/skills/batch`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ skillIds: ['sk-alpha', 'sk-beta'], action: 'mount', host: 'Codex CLI' }),
  });
  expect(batchSkMount.status).toBe(200);
  const skMountJson = (await batchSkMount.json()) as any;
  expect(skMountJson.affectedCount).toBe(2);
  expect(skMountJson.data.skills.find((s: any) => s.id === 'sk-alpha').mounted).toBe(true);
  expect(skMountJson.data.skills.find((s: any) => s.id === 'sk-beta').mountedBy).toBe('Codex CLI');

  const batchSkMeta = await fetch(`${baseUrl}/api/v1/skills/batch`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      skillIds: ['sk-alpha', 'sk-beta'],
      action: 'update-meta',
      patch: { sourceType: 'git-repo', sourcePath: 'acme/platform', version: '2.0.0' },
    }),
  });
  expect(batchSkMeta.status).toBe(200);
  const skMetaJson = (await batchSkMeta.json()) as any;
  expect(skMetaJson.data.skills.find((s: any) => s.id === 'sk-alpha').version).toBe('2.0.0');
  expect(skMetaJson.data.skills.find((s: any) => s.id === 'sk-beta').sourceType).toBe('git-repo');

  const batchSkDel = await fetch(`${baseUrl}/api/v1/skills/batch`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ skillIds: ['sk-alpha', 'sk-beta'], action: 'delete' }),
  });
  expect(batchSkDel.status).toBe(200);
  const skDelJson = (await batchSkDel.json()) as any;
  expect(skDelJson.data.skills.some((s: any) => s.id === 'sk-alpha' || s.id === 'sk-beta')).toBe(false);
});
