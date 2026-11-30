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

test('POST /console/login and /console/logout authenticate local browser sessions safely', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-login-test-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = crypto.randomUUID();
  const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], {
    env: {
      ...process.env,
      PORT: String(port),
      TOOLBOX_MCP_TOKEN: token,
      TOOLBOX_HOME: dir,
      TOOLBOX_DATA_FILE: path.join(dir, 'state.json'),
      TOOLBOX_LOCK_FILE: path.join(dir, 'toolbox.lock.json'),
      TOOLBOX_DEMO_DATA: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(`${baseUrl}/health`)).ok) {
          ready = true;
          break;
        }
      } catch {
        // wait for server readiness
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true);

    // 1. Cross-origin POST /console/login is blocked with 403
    const crossOrigin = await fetch(`${baseUrl}/console/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ credential: token }),
    });
    assert.equal(crossOrigin.status, 403);

    // 2. Wrong credential returns 401 and does not leak input or set cookie
    const wrongCred = 'wrong-credential-sample';
    const badRes = await fetch(`${baseUrl}/console/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ credential: wrongCred }),
    });
    assert.equal(badRes.status, 401);
    assert.equal(badRes.headers.has('set-cookie'), false);
    const badText = await badRes.text();
    assert.equal(badText.includes(wrongCred), false);

    // 3. Valid MCP token sets HttpOnly SameSite=Strict cookie and unlocks /api/v1/state
    const okRes = await fetch(`${baseUrl}/console/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ credential: token }),
    });
    assert.equal(okRes.status, 200);
    const setCookie = okRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookiePair = setCookie.split(';')[0];

    const stateRes = await fetch(`${baseUrl}/api/v1/state`, {
      headers: { Cookie: cookiePair, Origin: baseUrl },
    });
    assert.equal(stateRes.status, 200);

    // 4. Logout invalidates the session cookie
    const logoutRes = await fetch(`${baseUrl}/console/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, Origin: baseUrl },
      body: JSON.stringify({}),
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await fetch(`${baseUrl}/api/v1/state`, {
      headers: { Cookie: cookiePair, Origin: baseUrl },
    });
    assert.equal(afterLogout.status, 401);

    // 5. Full /console/login?code=... URL pasted into login form works once
    const sessionRes = await fetch(`${baseUrl}/api/v1/console/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const sessionJson = (await sessionRes.json()) as { data: { loginPath: string } };
    const codeLogin = await fetch(`${baseUrl}/console/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ credential: `${baseUrl}${sessionJson.data.loginPath}` }),
    });
    assert.equal(codeLogin.status, 200);
    const codeCookie = (codeLogin.headers.get('set-cookie') || '').split(';')[0];
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/state`, { headers: { Cookie: codeCookie, Origin: baseUrl } })).status,
      200
    );
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
