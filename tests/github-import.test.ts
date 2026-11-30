import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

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

test('Import Assistant supports GitHub repo server.json (e.g. upstash/context7) and README.md mcpServers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-gh-import-'));
  const githubPort = await getFreePort();
  const gatewayPort = await getFreePort();
  const token = crypto.randomUUID();

  const context7ServerJson = JSON.stringify({
    name: 'io.github.upstash/context7',
    title: 'Context7',
    version: '4.0.3',
    remotes: [
      {
        type: 'streamable-http',
        url: 'https://mcp.context7.com/mcp',
        headers: [{ name: 'Authorization', isSecret: true }],
      },
    ],
    packages: [{ registryType: 'npm', identifier: '@upstash/context7-mcp', version: '4.0.3' }],
  });

  const readmeOnlyMarkdown = [
    '# Sample MCP Repo',
    '```json',
    '{ "unrelated": true }',
    '```',
    '## MCP Config',
    '```json',
    JSON.stringify({ mcpServers: { 'readme-mcp': { command: 'npx', args: ['-y', '@example/mcp'] } } }),
    '```',
  ].join('\n');

  const githubMock = http.createServer((req, res) => {
    const u = req.url || '';
    if (u.startsWith('/repos/upstash/context7/contents/server.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          encoding: 'base64',
          content: Buffer.from(context7ServerJson, 'utf8').toString('base64'),
        })
      );
      return;
    }
    if (u.startsWith('/repos/example/readme-only/contents/README.md')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          encoding: 'base64',
          content: Buffer.from(readmeOnlyMarkdown, 'utf8').toString('base64'),
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });

  await new Promise<void>((r) => githubMock.listen(githubPort, '127.0.0.1', r));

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
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = `http://127.0.0.1:${gatewayPort}`;
  try {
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
    assert.equal(ready, true);

    const ctxPreviewRes = await fetch(`${baseUrl}/api/v1/import-assistant/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoUrl: 'https://github.com/upstash/context7' }),
    });
    assert.equal(ctxPreviewRes.status, 200);
    const ctxPreview = (await ctxPreviewRes.json()) as { data: { preview: Record<string, unknown> } };
    assert.equal(ctxPreview.data.preview.name, 'io-github-upstash-context7');
    assert.equal(ctxPreview.data.preview.protocol, 'http');
    assert.equal(ctxPreview.data.preview.commandOrUrl, 'https://mcp.context7.com/mcp');
    const confirmRes = await fetch(`${baseUrl}/api/v1/import-assistant/${(ctxPreview as any).data.confirmationId}/confirm`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(confirmRes.status, 200);
    const confirmJson = (await confirmRes.json()) as {
      data: { servers: Array<{ id: string; state: string; lastError?: string; secretRef?: string }> };
    };
    const importedCtx = confirmJson.data.servers.find((s) => s.id === 'io-github-upstash-context7');
    assert.ok(importedCtx);
    assert.equal(importedCtx.state, 'degraded');
    assert.equal(importedCtx.secretRef, 'vault://IO_GITHUB_UPSTASH_CONTEXT7_TOKEN');
    assert.match(importedCtx.lastError || '', /缺少 Vault 密钥/);

    const readmePreviewRes = await fetch(`${baseUrl}/api/v1/import-assistant/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoUrl: 'https://github.com/example/readme-only' }),
    });
    assert.equal(readmePreviewRes.status, 200);
    const readmePreview = (await readmePreviewRes.json()) as { data: { preview: Record<string, unknown> } };
    assert.equal(readmePreview.data.preview.name, 'readme-mcp');
    assert.equal(readmePreview.data.preview.protocol, 'stdio');
    assert.equal(readmePreview.data.preview.commandOrUrl, 'npx');
  } finally {
    await stopChild(child);
    await new Promise<void>((r) => githubMock.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
