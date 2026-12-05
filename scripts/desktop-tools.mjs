// Shared helpers for the desktop build scripts. Plain Node, no dependencies,
// so they run on Windows where a global `bun` is usually missing.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BUN_PACKAGES = {
  'win32-x64': 'bun-windows-x64',
  'win32-arm64': 'bun-windows-aarch64',
  'linux-x64': 'bun-linux-x64',
  'linux-arm64': 'bun-linux-aarch64',
  'darwin-x64': 'bun-darwin-x64',
  'darwin-arm64': 'bun-darwin-aarch64',
};

function runs(command) {
  const result = spawnSync(command, ['--version'], { stdio: 'ignore' });
  return result.status === 0;
}

/** Find a real bun executable: $BUN, then PATH, then pnpm's platform package. */
export function findBun() {
  if (process.env.BUN && runs(process.env.BUN)) return process.env.BUN;
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
  if (runs(exe)) return exe;
  if (process.env.BUN_INSTALL) {
    const installed = path.join(process.env.BUN_INSTALL, 'bin', exe);
    if (fs.existsSync(installed) && runs(installed)) return installed;
  }
  const pkg = BUN_PACKAGES[`${process.platform}-${process.arch}`];
  const store = path.join(ROOT, 'node_modules', '.pnpm');
  if (pkg && fs.existsSync(store)) {
    const prefix = `@oven+${pkg}@`;
    const dirs = fs.readdirSync(store).filter((d) => d.startsWith(prefix)).sort().reverse();
    for (const dir of dirs) {
      const candidate = path.join(store, dir, 'node_modules', '@oven', pkg, 'bin', exe);
      if (fs.existsSync(candidate) && runs(candidate)) return candidate;
    }
  }
  throw new Error('Cannot find a bun executable. Install bun, set $BUN, or run pnpm install.');
}

const FALLBACK_TRIPLES = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
};

/** Rust target triple for the sidecar name: $TAURI_ENV_TARGET_TRIPLE, rustc host, then platform map. */
export function targetTriple() {
  if (process.env.TAURI_ENV_TARGET_TRIPLE) return process.env.TAURI_ENV_TARGET_TRIPLE;
  const rustc = spawnSync('rustc', ['-vV'], { encoding: 'utf8' });
  const host = rustc.status === 0 ? /^host:\s*(\S+)/m.exec(rustc.stdout)?.[1] : undefined;
  if (host) return host;
  const fallback = FALLBACK_TRIPLES[`${process.platform}-${process.arch}`];
  if (!fallback) throw new Error(`Unsupported platform ${process.platform}-${process.arch}`);
  return fallback;
}

/** Map a Rust triple to bun's --target, or undefined to build for the host. */
export function bunTarget(triple) {
  const os = triple.includes('windows') ? 'windows' : triple.includes('apple') ? 'darwin' : triple.includes('linux') ? 'linux' : undefined;
  const arch = triple.startsWith('x86_64') ? 'x64' : triple.startsWith('aarch64') ? 'arm64' : undefined;
  return os && arch ? `bun-${os}-${arch}` : undefined;
}

export function run(command, args) {
  console.log(`> ${[command, ...args].join(' ')}`);
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
