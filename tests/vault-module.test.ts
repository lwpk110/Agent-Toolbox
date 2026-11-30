import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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

test('Vault module: sync secretRef, safe clear-on-delete vs hard delete, and optional vs required import env secrets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-vault-mod-'));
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

  const baseUrl = `http://127.0.0.1:${gatewayPort}`;
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };

  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(`${baseUrl}/health`)).ok) {
          ready = true;
          break;
        }
      } catch {
        // wait for server
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true, 'Gateway server did not become ready');

    // 1. Default sync.secretRef and PATCH /api/v1/sync/config
    const initStateRes = await fetch(`${baseUrl}/api/v1/state`, { headers });
    assert.equal(initStateRes.status, 200);
    const initState = (await initStateRes.json()).data;
    assert.equal(initState.sync.secretRef, 'vault://GITHUB_SYNC_PAT');

    const putCustomPat = await fetch(`${baseUrl}/api/v1/vault/CUSTOM_GH_PAT`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ value: 'ghp_custom_123456', serviceName: 'GitHub 同步' }),
    });
    assert.equal(putCustomPat.status, 200);

    const patchSyncRes = await fetch(`${baseUrl}/api/v1/sync/config`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ secretRef: 'vault://CUSTOM_GH_PAT' }),
    });
    assert.equal(patchSyncRes.status, 200);
    const afterPatch = (await patchSyncRes.json()).data;
    assert.equal(afterPatch.sync.secretRef, 'vault://CUSTOM_GH_PAT');
    const customEntryAfterPatch = afterPatch.vault.find((v: { key: string }) => v.key === 'CUSTOM_GH_PAT');
    assert.ok(customEntryAfterPatch, 'CUSTOM_GH_PAT must exist in vault');
    assert.equal(customEntryAfterPatch.configured, true);
    assert.ok(
      customEntryAfterPatch.referencedBy.includes('GitHub 同步'),
      'CUSTOM_GH_PAT referencedBy should include GitHub 同步'
    );

    // 2. DELETE /api/v1/vault/:key while referenced -> mode: 'cleared' and entry preserved
    const clearSyncSecretRes = await fetch(`${baseUrl}/api/v1/vault/CUSTOM_GH_PAT`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(clearSyncSecretRes.status, 200);
    const clearSyncJson = await clearSyncSecretRes.json();
    assert.equal(clearSyncJson.mode, 'cleared');
    const clearedEntry = clearSyncJson.data.vault.find((v: { key: string }) => v.key === 'CUSTOM_GH_PAT');
    assert.ok(clearedEntry, 'Referenced key should still exist after clear');
    assert.equal(clearedEntry.configured, false);
    assert.ok(clearedEntry.referencedBy.includes('GitHub 同步'));

    // Also test clearing vs deleting an MCP-referenced key vs standalone unreferenced key
    const addMcpRes = await fetch(`${baseUrl}/api/v1/servers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'vault-test-mcp',
        protocol: 'stdio',
        commandOrUrl: 'npx',
        args: ['-y', '@example/vault-test'],
        secretRef: 'vault://MCP_SERVICE_TOKEN',
        trustedCommand: true,
        connectOnStart: false,
      }),
    });
    assert.equal(addMcpRes.status, 200);

    await fetch(`${baseUrl}/api/v1/vault/MCP_SERVICE_TOKEN`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ value: 'secret-mcp-999' }),
    });

    const clearMcpSecretRes = await fetch(`${baseUrl}/api/v1/vault/MCP_SERVICE_TOKEN`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(clearMcpSecretRes.status, 200);
    const clearMcpJson = await clearMcpSecretRes.json();
    assert.equal(clearMcpJson.mode, 'cleared');
    const mcpEntryAfterClear = clearMcpJson.data.vault.find((v: { key: string }) => v.key === 'MCP_SERVICE_TOKEN');
    assert.ok(mcpEntryAfterClear);
    assert.equal(mcpEntryAfterClear.configured, false);
    assert.ok(mcpEntryAfterClear.referencedBy.includes('vault-test-mcp'));

    // Standalone unreferenced key -> mode: 'deleted' and completely removed
    await fetch(`${baseUrl}/api/v1/vault/UNREFERENCED_TEMP_KEY`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ value: 'temp-val-123' }),
    });
    const deleteUnrefRes = await fetch(`${baseUrl}/api/v1/vault/UNREFERENCED_TEMP_KEY`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(deleteUnrefRes.status, 200);
    const deleteUnrefJson = await deleteUnrefRes.json();
    assert.equal(deleteUnrefJson.mode, 'deleted');
    assert.equal(
      deleteUnrefJson.data.vault.find((v: { key: string }) => v.key === 'UNREFERENCED_TEMP_KEY'),
      undefined
    );

    // 3. Optional env vars (isRequired: false) vs selectedOptionalEnvKeys on confirm
    const serverJsonWithOptional = JSON.stringify({
      name: 'io.github.example/optional-key-mcp',
      title: 'Optional Key MCP',
      version: '1.0.0',
      packages: [
        {
          registryType: 'npm',
          identifier: '@example/optional-key-mcp',
          version: '1.0.0',
          environmentVariables: [
            {
              name: 'CONTEXT7_API_KEY',
              description: 'Optional higher rate limit key',
              isSecret: true,
              isRequired: false,
            },
            {
              name: 'REQUIRED_API_KEY',
              description: 'Mandatory credential',
              isSecret: true,
              isRequired: true,
            },
          ],
        },
      ],
    });

    // 3a. Preview & confirm WITHOUT selecting optional env var
    const preview1Res = await fetch(`${baseUrl}/api/v1/import-assistant/preview`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ material: serverJsonWithOptional }),
    });
    assert.equal(preview1Res.status, 200);
    const preview1Data = (await preview1Res.json()).data;
    const preview1 = preview1Data.preview;
    assert.ok(Array.isArray(preview1.optionalEnvVars), 'preview.optionalEnvVars should be an array');
    assert.equal(preview1.optionalEnvVars.length, 1);
    assert.equal(preview1.optionalEnvVars[0].name, 'CONTEXT7_API_KEY');
    assert.ok(
      preview1.vaultRefs.some((k: string) => k.includes('REQUIRED_API_KEY')),
      'Required secret env var should be in vaultRefs'
    );
    assert.equal(
      preview1.vaultRefs.some((k: string) => k.includes('CONTEXT7_API_KEY')),
      false,
      'Optional secret env var must NOT be auto-bound in vaultRefs'
    );

    const confirm1Res = await fetch(`${baseUrl}/api/v1/import-assistant/${preview1Data.confirmationId}/confirm`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ trustedCommand: true }),
    });
    assert.equal(confirm1Res.status, 200);
    const stateAfterConfirm1 = (await confirm1Res.json()).data;
    const srv1 = stateAfterConfirm1.servers.find((s: { name: string }) => s.name === 'io-github-example-optional-key-mcp');
    assert.ok(srv1, 'First imported server should exist');
    assert.ok(srv1.env?.REQUIRED_API_KEY?.startsWith('vault://'), 'REQUIRED_API_KEY should be bound');
    assert.equal(srv1.env?.CONTEXT7_API_KEY, undefined, 'Optional CONTEXT7_API_KEY should not be bound by default');

    // 3b. Preview & confirm WITH selectedOptionalEnvKeys: ['CONTEXT7_API_KEY']
    const serverJsonWithOptional2 = JSON.stringify({
      name: 'io.github.example/optional-key-mcp-2',
      title: 'Optional Key MCP 2',
      version: '1.0.0',
      packages: [
        {
          registryType: 'npm',
          identifier: '@example/optional-key-mcp-2',
          version: '1.0.0',
          environmentVariables: [
            {
              name: 'CONTEXT7_API_KEY',
              description: 'Optional higher rate limit key',
              isSecret: true,
              isRequired: false,
            },
          ],
        },
      ],
    });

    const preview2Res = await fetch(`${baseUrl}/api/v1/import-assistant/preview`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ material: serverJsonWithOptional2 }),
    });
    assert.equal(preview2Res.status, 200);
    const preview2Data = (await preview2Res.json()).data;

    const confirm2Res = await fetch(`${baseUrl}/api/v1/import-assistant/${preview2Data.confirmationId}/confirm`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        trustedCommand: true,
        selectedOptionalEnvKeys: ['CONTEXT7_API_KEY'],
      }),
    });
    assert.equal(confirm2Res.status, 200);
    const stateAfterConfirm2 = (await confirm2Res.json()).data;
    const srv2 = stateAfterConfirm2.servers.find((s: { name: string }) => s.name === 'io-github-example-optional-key-mcp-2');
    assert.ok(srv2, 'Second imported server should exist');
    assert.ok(
      srv2.env?.CONTEXT7_API_KEY?.startsWith('vault://'),
      'CONTEXT7_API_KEY should be bound to vault:// when selected'
    );
    const expectedVaultKey = srv2.env.CONTEXT7_API_KEY.slice('vault://'.length);
    const optVaultEntry = stateAfterConfirm2.vault.find((v: { key: string }) => v.key === expectedVaultKey);
    assert.ok(optVaultEntry, 'Opt-in optional key must be registered in Vault');
    assert.equal(optVaultEntry.configured, false);
    assert.ok(optVaultEntry.referencedBy.includes('io-github-example-optional-key-mcp-2'));
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Vault module reconciles unbound env keys and degraded remote auth endpoints from existing state.json on startup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-vault-reconcile-'));
  const dataFile = path.join(dir, 'state.json');
  const gatewayPort = await getFreePort();
  const token = crypto.randomUUID();

  fs.writeFileSync(
    dataFile,
    JSON.stringify({
      schemaVersion: 1,
      visibility: { showDemo: false, showFixtures: false },
      servers: [
        {
          id: 'io-github-upstash-context7',
          name: 'io-github-upstash-context7',
          origin: 'real',
          protocol: 'http',
          commandOrUrl: 'https://mcp.context7.com/mcp',
          args: [],
          env: { CONTEXT7_API_KEY: '' },
          defaultMode: 'pinned',
          enabled: true,
          connectOnStart: false,
          state: 'ok',
          tools: [],
          resources: [],
          prompts: [],
          resourceTemplates: [],
        },
        {
          id: 'io-github-github-github-mcp-server',
          name: 'io-github-github-github-mcp-server',
          origin: 'real',
          protocol: 'http',
          commandOrUrl: 'https://api.githubcopilot.com/mcp/',
          args: [],
          defaultMode: 'pinned',
          enabled: true,
          connectOnStart: false,
          state: 'degraded',
          tools: [],
          resources: [],
          prompts: [],
          resourceTemplates: [],
        },
      ],
      vaultEntries: [],
      sync: { repo: 'lwpk110/Agent-Toolbox', branch: 'toolbox-sync', ahead: 0, pushed: false },
    }),
    'utf8'
  );

  const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], {
    env: {
      ...process.env,
      PORT: String(gatewayPort),
      TOOLBOX_MCP_TOKEN: token,
      TOOLBOX_HOME: dir,
      TOOLBOX_DATA_FILE: dataFile,
      TOOLBOX_LOCK_FILE: path.join(dir, 'toolbox.lock.json'),
      TOOLBOX_DEMO_DATA: 'off',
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
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true);

    const stateRes = await fetch(`${baseUrl}/api/v1/state`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(stateRes.status, 200);
    const snap = (await stateRes.json()).data;

    const ctxKey = snap.vault.find((v: { key: string }) => v.key === 'CONTEXT7_API_KEY');
    assert.ok(ctxKey, 'CONTEXT7_API_KEY should be reconciled into Vault');
    assert.equal(ctxKey.configured, false);
    assert.ok(ctxKey.referencedBy.includes('io-github-upstash-context7'));

    const ghMcpKey = snap.vault.find(
      (v: { key: string }) => v.key === 'IO_GITHUB_GITHUB_GITHUB_MCP_SERVER_TOKEN'
    );
    assert.ok(ghMcpKey, 'GitHub MCP Server token should be reconciled into Vault');
    assert.equal(ghMcpKey.configured, false);
    assert.ok(ghMcpKey.referencedBy.includes('io-github-github-github-mcp-server'));

    const syncKey = snap.vault.find((v: { key: string }) => v.key === 'GITHUB_SYNC_PAT');
    assert.ok(syncKey, 'GITHUB_SYNC_PAT should be reconciled into Vault');
    assert.equal(syncKey.configured, false);
    assert.ok(syncKey.referencedBy.includes('GitHub 同步'));
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
