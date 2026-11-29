import path from 'node:path';
import type { McpServer } from '../types/toolbox';

const allowedLaunchers = new Set(['node', 'npx', 'bun', 'bunx', 'python', 'python3', 'uv', 'uvx', 'deno']);

function launcherBasename(command: string): string {
  return path.basename(command).toLowerCase().replace(/\.exe$/i, '');
}

export function stdioCommandError(command: string, args: string[] = [], options: { trusted?: boolean; allowCustomCommand?: boolean } = {}): string | undefined {
  const value = command.trim();
  if (!value || /[\0\r\n;&|`$<>]/.test(value) || /\s/.test(value)) return 'stdio command must be one executable without shell syntax.';
  const basename = launcherBasename(value);
  const absolute = path.isAbsolute(value);
  if (absolute ? !allowedLaunchers.has(basename) && !options.allowCustomCommand : !allowedLaunchers.has(basename)) {
    return `stdio command is not allowed: ${basename}`;
  }
  if (options.trusted) return undefined;
  const dangerous = basename === 'npx' && args.some(arg => arg === '-c' || arg === '--call')
    || basename === 'uvx' && args.includes('--from')
    || basename === 'node' && args.some(arg => ['-e', '--eval', '-p'].includes(arg))
    || ['python', 'python3'].includes(basename) && args.includes('-c')
    || basename === 'bun' && args.includes('-e')
    || basename === 'deno' && args[0] === 'eval';
  return dangerous ? 'stdio command uses a dangerous launcher argument and requires explicit trust.' : undefined;
}

export function assertStdioServerAllowed(server: McpServer): void {
  const error = stdioCommandError(server.commandOrUrl, server.args || [], {
    trusted: server.trustedCommand === true,
    allowCustomCommand: server.customCommandApproved === true,
  });
  if (error) throw new Error(error);
}

export function stdioRequiresCustomCommandApproval(command: string): boolean {
  const value = command.trim();
  if (!value || /[\0\r\n;&|`$<>]/.test(value) || /\s/.test(value)) return false;
  return path.isAbsolute(value) && !allowedLaunchers.has(launcherBasename(value));
}

export function stdioRequiresCommandTrust(command: string, args: string[] = []): boolean {
  return stdioCommandError(command, args, { allowCustomCommand: true }) === 'stdio command uses a dangerous launcher argument and requires explicit trust.';
}
