import crypto from 'node:crypto';
import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GatewayStore } from '../src/server/gatewayStore';
import { createMcpHandler } from '../src/server/mcpHandler';
import { canonicalJson, toolFingerprint } from '../src/server/integrity';
import { signedToolMetadata, validatedCapabilities } from '../src/server/capabilityMetadata';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const patternSecret = ['ghp', 'sandboxFingerprintPat12abcd'].join('_');
const vaultSecret = ['plainvault', 'fingerprint', 'secret'].join('-');
const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'c2lnbmF0dXJlMTIzNDU2'].join('.');

test('legacy three-field fingerprint stays stable and new signed fields change it', () => {
  const legacy = {
    name: 'echo',
    description: 'Echo text from a real stdio child process',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  };
  expect(toolFingerprint(legacy)).toBe('3e964a8967f5d48140fd8234d718bfb7eb94969837a41c04dd976e36d3593689');
  expect(toolFingerprint({ ...legacy, title: undefined, execution: undefined })).toBe(toolFingerprint(legacy));
  expect(signedToolMetadata(legacy).title).toBe(undefined);
  expect(signedToolMetadata(legacy).execution).toBe(undefined);
  expect(toolFingerprint({ ...legacy, title: 'Echo' }) === toolFingerprint(legacy)).toBe(false);
  expect(toolFingerprint({ ...legacy, outputSchema: { type: 'object', properties: { text: { type: 'string' } } } }) === toolFingerprint(legacy)).toBe(false);
  expect(toolFingerprint({ ...legacy, annotations: { readOnlyHint: true } }) === toolFingerprint(legacy)).toBe(false);
  const execution = { taskSupport: 'forbidden', extra: { z: 1, a: 2 } };
  expect(toolFingerprint({ ...legacy, execution })).toBe(toolFingerprint({ ...legacy, execution: { extra: { a: 2, z: 1 }, taskSupport: 'forbidden' } }));
  expect(toolFingerprint({ ...legacy, annotations: { b: true, a: false } })).toBe(toolFingerprint({ ...legacy, annotations: { a: false, b: true } }));
  expect(canonicalJson({ execution })).toBe(canonicalJson({ execution: { extra: { a: 2, z: 1 }, taskSupport: 'forbidden' } }));
});

test('capability adoption keeps signed tool fields and drops invalid shapes', () => {
  const tools = validatedCapabilities<any>('svc', 'tool', [
    {
      name: 'ok',
      inputSchema: { type: 'object' },
      title: 'T',
      outputSchema: { type: 'object', properties: { z: { type: 'string' }, a: { type: 'number' } } },
      execution: { taskSupport: 'forbidden' },
      annotations: { readOnlyHint: true, title: 'Ok' },
    },
    { name: 'bad-output', inputSchema: { type: 'object' }, outputSchema: 'nope' },
    { name: 'bad-execution', inputSchema: { type: 'object' }, execution: 'optional' },
    { name: 'bad-title', inputSchema: { type: 'object' }, title: 1 },
  ]);
  expect(tools.map((tool) => tool.name)).toEqual(['ok']);
  expect(tools[0].title).toBe('T');
  expect(tools[0].execution).toEqual({ taskSupport: 'forbidden' });
  expect(tools[0].outputSchema.properties.a.type).toBe('number');
});

test('real stdio fixture quarantines signed-field edits and blocks secrets before downstream execution', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fingerprint-secrets-'));
  dirs.push(dir);
  const output = path.join(dir, 'result.json');
  const lockFile = path.join(dir, 'toolbox.lock.json');
  let logs = '';
  await new Promise<void>((resolve, reject) => {
    const child = spawn('node', ['--import', 'tsx/esm', 'tests/fixtures/check-fingerprint-secrets.ts', output], {
      env: { ...process.env, TOOLBOX_LOCK_FILE: lockFile, TOOLBOX_DEMO_DATA: 'off' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => { logs += String(chunk); });
    child.stderr.on('data', (chunk) => { logs += String(chunk); });
    child.on('error', reject);
    const timeout = setTimeout(() => { child.kill(); reject(new Error(`Fingerprint/secret scenario timeout: ${logs}`)); }, 90000);
    child.on('exit', (code, signal) => {
      clearTimeout(timeout);
      if (code === 0 && !signal) resolve();
      else reject(new Error(`Fingerprint/secret scenario failed (${code}, ${signal}): ${logs}`));
    });
  });
  const raw = fs.readFileSync(output, 'utf8');
  for (const secret of [patternSecret, vaultSecret, jwt, 'must-not-forward']) {
    expect(raw.includes(secret)).toBe(false);
    expect(logs.includes(secret)).toBe(false);
  }
  const result = JSON.parse(raw);
  expect(result.showDemo).toBe(false);
  expect(result.persistedShowDemo).toBe(false);
  expect(result.cleanOk).toBe(true);
  expect(result.mutations.map((item: { kind: string }) => item.kind)).toEqual(['outputSchema', 'title', 'annotations', 'execution']);
  for (const item of result.mutations) {
    expect(item.code).toBe(-32001);
    expect(item.message).toBe('Tool quarantined: schema hash mismatch');
    expect(item.descriptionsEqual).toBe(true);
    expect(item.schemaDiff).toBe('');
    expect(item.descriptionDiff).toBe('');
    expect(item.callsDelta).toBe(0);
    expect(item.markerPresent).toBe(true);
    expect(item.signedDiff).toContain('--- locked/signed-fields');
    expect(item.signedDiff).toContain('+++ live/signed-fields');
  }
  expect(result.argumentCallsDelta).toBe(0);
  expect(result.argumentLeak).toBe(false);
  expect(result.patternCode).toBe(-32007);
  expect(result.patternMessage).toBe('Tool call blocked: arguments contain a secret');
  expect(result.nestedCode).toBe(-32007);
  expect(result.vaultCode).toBe(-32007);
  expect(result.wrappedCode).toBe(-32007);
  expect(result.redactedLeak).toBe(false);
  expect(result.redactedHasPlaceholder).toBe(true);
  expect(result.rejectCode).toBe(-32007);
  expect(result.rejectMessage).toBe('Tool result rejected: response contains a secret');
  expect(result.rejectLeak).toBe(false);
  expect(result.vaultRedactedLeak).toBe(false);
  expect(result.vaultRedactedHasPlaceholder).toBe(true);
  expect(result.vaultRejectCode).toBe(-32007);
  expect(result.vaultRejectLeak).toBe(false);
  expect(result.responseCallsDelta).toBe(4);
  expect(result.disabledArgumentReached).toBe(true);
  expect(result.disabledArgumentReturnedSecret).toBe(true);
  expect(result.disabledResponseReturnedSecret).toBe(true);
  expect(result.persistedMode).toBe('reject');
});

test('mounted skill script is not started when tools/call arguments contain a secret', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fingerprint-skill-'));
  dirs.push(dir);
  const store = new GatewayStore({ dataFile: path.join(dir, 'state.json'), lockFile: path.join(dir, 'lock.json') });
  store.setVisibility({ showDemo: false, showFixtures: true });
  const skillDir = path.resolve('skills/runtime-probe');
  const skillMd = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
  const script = fs.readFileSync(path.join(skillDir, 'scripts/probe.ts'), 'utf8');
  const imported = store.createSkill({
    id: 'runtime-probe', skillMarkdown: skillMd, sourceType: 'workspace', sourcePath: 'skills/runtime-probe',
    files: [{ path: 'SKILL.md', content: skillMd }, { path: 'scripts/probe.ts', content: script }],
  });
  expect(imported.skill?.origin).toBe('real');
  store.mountSkill('runtime-probe', 'Codex CLI');
  const handle = createMcpHandler(store);
  const name = 'skill_runtime_probe__probe';
  const secret = ['ghp', 'sandboxSkillArgumentPat12'].join('_');
  const request = (id: string, token: string) => handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { token } } }, { hostName: 'Codex CLI' });
  const blocked = await request('blocked', secret);
  expect(blocked.error.code).toBe(-32007);
  expect(blocked.error.message).toBe('Tool call blocked: arguments contain a secret');
  expect(JSON.stringify(blocked).includes(secret)).toBe(false);
  const audit = store.getSnapshot().auditLogs.find((item) => item.requestPayload.id === 'blocked');
  expect(JSON.stringify(audit).includes(secret)).toBe(false);
  expect(JSON.stringify(audit).includes('[REDACTED_BY_TOOLBOX]')).toBe(true);
  const safe = await request('safe', `probe-${crypto.randomUUID()}`);
  expect(JSON.parse(safe.result.content[0].text).marker).toBe('AGENT_TOOLBOX_SKILL_PROBE_OK');
});
