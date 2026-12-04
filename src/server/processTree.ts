import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';

export function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function signalPids(pids: number[], signal: NodeJS.Signals | number) {
  for (const pid of pids) {
    try { process.kill(pid, signal); } catch { /* already exited */ }
  }
}

function childrenOf(ppid: number): number[] {
  try {
    const raw = fs.readFileSync(`/proc/${ppid}/task/${ppid}/children`, 'utf8').trim();
    if (raw) return raw.split(/\s+/).map(Number).filter(Boolean);
  } catch { /* fall through to a status scan */ }
  const kids: number[] = [];
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const status = fs.readFileSync(`/proc/${entry}/status`, 'utf8');
        const match = status.match(/^PPid:\s+(\d+)/m);
        if (match && Number(match[1]) === ppid) kids.push(Number(entry));
      } catch { /* process exited mid-scan */ }
    }
  } catch { /* /proc is unavailable */ }
  return kids;
}

export function collectDescendantPids(root: number): number[] {
  const found = new Set<number>();
  const visit = (pid: number) => {
    if (!pid || found.has(pid)) return;
    found.add(pid);
    for (const child of childrenOf(pid)) visit(child);
  };
  visit(root);
  return [...found];
}

export function collectPidsByTreeToken(token: string): number[] {
  if (!token) return [];
  const needle = `TOOLBOX_STDIO_TREE=${token}`;
  const found: number[] = [];
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      try {
        const env = fs.readFileSync(`/proc/${entry}/environ`, 'latin1');
        if (env.split('\0').includes(needle)) found.push(pid);
      } catch { /* no permission or process exited */ }
    }
  } catch { /* /proc is unavailable */ }
  return found;
}

export function createStdioTreeToken(serverId: string): string {
  return `tb-${serverId}-${process.pid}-${Date.now()}`;
}

const childRunning = (child?: ChildProcess | null) => Boolean(child && child.exitCode === null && child.signalCode === null);

/**
 * Windows has no /proc or process groups. `taskkill /T /F` walks the live parent/child
 * links, so it must run before the direct child is terminated (an orphaned grandchild
 * can no longer be found through its dead parent).
 */
function killWindowsTree(pid: number | null, child: ChildProcess | null | undefined, waitMs: number): Promise<void> {
  return new Promise(resolve => {
    // Never taskkill a PID whose owner already exited: it may have been reused.
    const live = pid !== null && (child ? childRunning(child) : isPidAlive(pid));
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { if (childRunning(child)) child?.kill(); } catch { /* already exiting */ }
      if (!pid) { resolve(); return; }
      const deadline = Date.now() + waitMs;
      const wait = () => {
        if (!isPidAlive(pid) || Date.now() >= deadline) resolve();
        else setTimeout(wait, 25);
      };
      wait();
    };
    if (!live) { finish(); return; }
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false });
      const timer = setTimeout(finish, 2000);
      const done = () => { clearTimeout(timer); finish(); };
      killer.once('exit', done);
      killer.once('error', done);
    } catch {
      finish();
    }
  });
}

export function killProcessTree(opts: {
  pid?: number | null;
  child?: ChildProcess | null;
  token?: string;
  graceMs?: number;
  waitMs?: number;
  /** PIDs recorded earlier by the caller (e.g. descendants seen while the tree was alive). */
  extraPids?: Iterable<number>;
}): Promise<void> {
  const pid = opts.pid ?? opts.child?.pid ?? null;
  const token = opts.token ?? '';
  const graceMs = opts.graceMs ?? 300;
  const waitMs = opts.waitMs ?? 500;
  if (process.platform === 'win32') return killWindowsTree(pid, opts.child, waitMs);
  const known = new Set<number>(opts.extraPids ?? []);
  const record = () => {
    if (pid) {
      known.add(pid);
      for (const child of collectDescendantPids(pid)) known.add(child);
    }
    if (token) {
      for (const child of collectPidsByTreeToken(token)) known.add(child);
    }
  };
  record();
  if (!pid && known.size === 0) return Promise.resolve();

  const signalTree = (signal: NodeJS.Signals) => {
    if (pid && process.platform !== 'win32') {
      try { process.kill(-pid, signal); } catch { /* group may not exist */ }
    }
    signalPids([...known], signal);
    try { opts.child?.kill(signal); } catch { /* already exiting */ }
  };

  signalTree('SIGTERM');
  return new Promise(resolve => {
    const finish = () => resolve();
    setTimeout(() => {
      record();
      signalTree('SIGKILL');
      const deadline = Date.now() + waitMs;
      const wait = () => {
        record();
        if ([...known].every(p => !isPidAlive(p)) || Date.now() >= deadline) finish();
        else setTimeout(wait, 25);
      };
      wait();
    }, graceMs);
  });
}
