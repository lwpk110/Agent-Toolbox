import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bunTarget, findBun } from '../scripts/desktop-tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));

const canListen = await new Promise<boolean>((resolve) => {
  const probe = net.createServer();
  probe.once('error', () => resolve(false));
  probe.listen(0, '127.0.0.1', () => probe.close(() => resolve(true)));
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const children: ChildProcess[] = [];
const tempDirs: string[] = [];
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL');
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('tauri config builds the web console without a global bun and bundles for Windows and Linux', () => {
  const conf = readJson('src-tauri/tauri.conf.json');
  expect(conf.build.beforeBuildCommand).toBe('node scripts/desktop-build-web.mjs');
  for (const target of ['appimage', 'msi', 'nsis']) expect(conf.bundle.targets).toContain(target);
  expect(conf.bundle.externalBin).toEqual(['binaries/agent-toolbox-gateway']);
});

test('desktop package scripts go through the cross-platform sidecar builder', () => {
  const { scripts } = readJson('package.json');
  expect(scripts['desktop:sidecar']).toBe('node scripts/build-desktop-sidecar.mjs');
  expect(scripts['desktop:build:linux']).toContain('scripts/bundle-linux-appimage.sh');
  expect(scripts['desktop:build:windows']).toContain('--bundles msi,nsis');
});

test('rust target triples map to bun compile targets', () => {
  expect(bunTarget('x86_64-pc-windows-msvc')).toBe('bun-windows-x64');
  expect(bunTarget('x86_64-unknown-linux-gnu')).toBe('bun-linux-x64');
  expect(bunTarget('aarch64-apple-darwin')).toBe('bun-darwin-arm64');
  expect(bunTarget('riscv64gc-unknown-linux-gnu')).toBeUndefined();
  expect(typeof findBun()).toBe('string');
});

(canListen ? test : test.skip)('desktop gateway shuts down and removes daemon.lock when stdin closes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atb-stdin-eof-'));
  tempDirs.push(tmp);
  const home = path.join(tmp, 'home');
  const lockPath = path.join(home, 'daemon.lock');
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: '0',
    TOOLBOX_DESKTOP: '1',
    TOOLBOX_SHUTDOWN_ON_STDIN_EOF: '1',
    TOOLBOX_HOME: home,
    TOOLBOX_DATA_FILE: path.join(tmp, 'data', 'gateway-state.json'),
    TOOLBOX_DEMO_DATA: 'off',
  };
  const child = spawn(process.execPath, ['server.ts'], { cwd: ROOT, env, stdio: ['pipe', 'ignore', 'ignore'] });
  children.push(child);
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));

  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(lockPath) && Date.now() < deadline && child.exitCode === null) {
    await sleep(100);
  }
  expect(fs.existsSync(lockPath)).toBe(true);
  expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid).toBe(child.pid);

  child.stdin!.end();
  const code = await Promise.race([exited, sleep(10_000).then(() => 'timeout' as const)]);
  expect(code).toBe(0);
  expect(fs.existsSync(lockPath)).toBe(false);
}, 40_000);
