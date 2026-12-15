import 'dotenv/config';
import { guardedFetch, validateOutboundUrl } from './src/server/outboundUrlGuard';
import { stdioRequiresCommandTrust, stdioRequiresCustomCommandApproval } from './src/server/stdioCommandPolicy';
import { mcpToken } from './src/server/mcpCredentials';
import express from 'express';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { handleMcpMessage, rpcError } from './src/server/mcpHandler';
import { McpSessionManager, writeMcpEvent, type McpSession } from './src/server/mcpSessionManager';
import fs from 'fs';
import path from 'path';
import net from 'node:net';
import {
  countWorkspaceDocs,
  findWorkspaceDoc,
  listWorkspaceDocs,
  walkWorkspaceDocs,
} from './src/server/workspaceDocs';
import type {
  CodexTargetPlatform,
  ExposureMode,
  HostScope,
  McpServerSourceType,
  MiddlewareId,
  SkillHostOrigin,
  SkillSourceType,
  TransportProtocol,
} from './src/types/toolbox';
import {
  classifySkillFile,
  gatewayStore,
  parseSkillFrontmatter,
} from './src/server/gatewayStore';
import {
  fetchGitHubSkillBundles,
  listLocalSkillCandidates,
  listWorkspaceSkillCandidates,
  MAX_SKILL_BUNDLE_FILE_BYTES as MAX_WORKSPACE_FILE_BYTES,
  parseGitHubRepoUrl,
  readLocalSkillBundle,
  readSkillDirectoryFromRoot,
  scanGitHubRepoSkills,
} from './src/server/skillDiscovery';
import { downstreamPool } from './src/server/downstreamPool';
import { getDaemonLockPath, removeDaemonLockIfOwner, writeDaemonLock } from './src/server/daemonLock';
import {
  getCodexIntegrationStatus,
  installAgentToolboxToCodex,
  normalizeTargetPlatform,
  readRawCodexServersForImport,
  uninstallAgentToolboxFromCodex,
} from './src/server/adapters/codex';

if (process.argv.includes('--production')) {
  process.env.NODE_ENV = 'production';
}

const app = express();
let PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = process.cwd();
const DOCS_DIR = path.resolve(ROOT_DIR, 'docs');
const SKILLS_DIR = path.resolve(ROOT_DIR, 'skills');
const PROTOTYPE_DIR = path.resolve(ROOT_DIR, 'prototype');
const DIST_DIR = path.resolve(ROOT_DIR, 'dist');

const BIND_ADDRESS = process.env.TOOLBOX_BIND_ADDRESS || '127.0.0.1';
const ALLOW_UNAUTHENTICATED = process.argv.includes('--allow-unauthenticated');
const isLoopback = (hostname: string) => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname.toLowerCase());
const MCP_TOKEN = mcpToken();
const hasMcpToken = (req: express.Request) => req.get('authorization') === `Bearer ${MCP_TOKEN}`;
const MCP_CORS_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, X-Toolbox-Host',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version',
};
app.all(['/api/mcp', '/api/mcp/messages', '/api/mcp/sse'], (req, res, next) => {
  const origin = req.get('origin');
  try {
    const host = req.get('host') || '';
    const authority = new URL(`http://${host}`);
    if (!host || !isLoopback(authority.hostname) || authority.username || authority.password || authority.pathname !== '/' || authority.search || authority.hash) throw new Error();
    if (origin !== undefined) {
      const parsed = new URL(origin);
      if (!['http:', 'https:'].includes(parsed.protocol) || !isLoopback(parsed.hostname) || parsed.origin !== origin) throw new Error();
    }
  } catch {
    res.status(403).json({ error: 'MCP requires a local Host and Origin' });
    return;
  }
  res.vary('Origin');
  if (origin !== undefined) {
    const headers = { ...MCP_CORS_HEADERS, 'Access-Control-Allow-Origin': origin };
    for (const [name, value] of Object.entries(headers)) {
      if (!res.hasHeader(name)) res.setHeader(name, value);
    }
    if (req.method === 'OPTIONS' && req.get('access-control-request-method')?.trim()) {
      res.status(204).end();
      return;
    }
  }
  if (!ALLOW_UNAUTHENTICATED && !hasMcpToken(req)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    res.status(401).json({ error: 'MCP authentication required' });
    return;
  }
  next();
});

const consoleCodes = new Map<string, number>();
const consoleSessions = new Set<string>();
let consoleCookieName = `agent_toolbox_console_${PORT}`;
// Console checks precede body parsing and every management route.
function consoleLocalRequest(req: express.Request): boolean {
  try {
    const host = req.get('host') || '';
    const authority = new URL(`http://${host}`);
    if (!host || !isLoopback(authority.hostname) || authority.username || authority.password || authority.pathname !== '/' || authority.search || authority.hash) return false;
    const origin = req.get('origin');
    if (origin !== undefined) {
      const parsed = new URL(origin);
      if (!['http:', 'https:'].includes(parsed.protocol) || !isLoopback(parsed.hostname) || parsed.origin !== origin) return false;
    }
    return true;
  } catch { return false; }
}
function consoleBearer(req: express.Request): boolean {
  // Hash to equal-length buffers so malformed lengths cannot throw or leak comparison timing.
  const digest = (value: string) => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(digest(req.get('authorization') || ''), digest(`Bearer ${MCP_TOKEN}`));
}
app.use('/api/v1', (req, res, next) => {
  if (!consoleLocalRequest(req)) {
    sendErr(res, 403, 'CONSOLE_ORIGIN_FORBIDDEN', 'Console requires a local Host and Origin');
    return;
  }
  if (ALLOW_UNAUTHENTICATED || consoleBearer(req)) { next(); return; }
  const cookie = (req.get('cookie') || '').split(';').map(part => part.trim()).find(part => part.startsWith(`${consoleCookieName}=`))?.slice(consoleCookieName.length + 1);
  if (cookie && consoleSessions.has(cookie)) {
    const sameOrigin = req.get('origin') !== undefined
      ? req.get('origin') === `http://${req.get('host')}`
      : req.get('sec-fetch-site') === 'same-origin';
    if (!sameOrigin) {
      sendErr(res, 403, 'CONSOLE_ORIGIN_FORBIDDEN', 'Console session requires same-origin requests');
      return;
    }
    next(); return;
  }
  sendErr(res, 401, 'CONSOLE_AUTH_REQUIRED', 'Console authentication required');
});
app.post('/api/v1/console/session', (req, res) => {
  // Even the development bypass and existing sessions cannot mint login codes.
  if (!consoleBearer(req)) {
    sendErr(res, 401, 'CONSOLE_AUTH_REQUIRED', 'Console authentication required');
    return;
  }
  const now = Date.now();
  for (const [code, expiry] of consoleCodes) if (expiry <= now) consoleCodes.delete(code);
  const code = crypto.randomBytes(32).toString('hex');
  const expiresAt = now + 60_000;
  consoleCodes.set(code, expiresAt);
  sendOk(res, { code, loginPath: `/console/login?code=${code}`, expiresAt: new Date(expiresAt).toISOString() });
});
app.get('/console/login', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!consoleLocalRequest(req)) {
    sendErr(res, 403, 'CONSOLE_ORIGIN_FORBIDDEN', 'Console requires a local Host and Origin');
    return;
  }
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const expiry = consoleCodes.get(code);
  consoleCodes.delete(code);
  if (!expiry || expiry <= Date.now()) {
    sendErr(res, 401, 'CONSOLE_AUTH_REQUIRED', 'Invalid or expired console login');
    return;
  }
  const session = crypto.randomBytes(32).toString('hex');
  consoleSessions.add(session);
  res.setHeader('Set-Cookie', `${consoleCookieName}=${session}; HttpOnly; SameSite=Strict; Path=/`);
  res.redirect(303, '/');
});
app.post('/console/login', express.json({ limit: '16kb' }), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!consoleLocalRequest(req)) {
    sendErr(res, 403, 'CONSOLE_ORIGIN_FORBIDDEN', 'Console requires a local Host and Origin');
    return;
  }
  const sameOrigin = req.get('origin') !== undefined
    ? req.get('origin') === `http://${req.get('host')}`
    : req.get('sec-fetch-site') === 'same-origin';
  if (!sameOrigin) {
    sendErr(res, 403, 'CONSOLE_ORIGIN_FORBIDDEN', 'Console login requires same-origin requests');
    return;
  }
  const rawInput =
    typeof req.body?.credential === 'string'
      ? req.body.credential
      : typeof req.body?.token === 'string'
      ? req.body.token
      : typeof req.body?.code === 'string'
      ? req.body.code
      : '';
  let candidate = rawInput.trim();
  if (candidate.includes('code=')) {
    try {
      const parsed = new URL(candidate.startsWith('http') ? candidate : `http://127.0.0.1${candidate.startsWith('/') ? '' : '/'}${candidate}`);
      const qCode = parsed.searchParams.get('code');
      if (qCode) candidate = qCode.trim();
    } catch {
      // keep raw candidate
    }
  }
  if (!candidate) {
    sendErr(res, 401, 'CONSOLE_AUTH_REQUIRED', '请输入本地 MCP Token 或一次性登录码。');
    return;
  }
  const digest = (value: string) => crypto.createHash('sha256').update(value).digest();
  const matchesToken = crypto.timingSafeEqual(digest(candidate), digest(MCP_TOKEN));
  let matchesCode = false;
  if (!matchesToken) {
    const expiry = consoleCodes.get(candidate);
    consoleCodes.delete(candidate);
    if (expiry && expiry > Date.now()) {
      matchesCode = true;
    }
  }
  if (!matchesToken && !matchesCode) {
    sendErr(res, 401, 'CONSOLE_AUTH_REQUIRED', '访问凭证无效或登录码已过期，请检查 data/mcp-token 或重新生成。');
    return;
  }
  const session = crypto.randomBytes(32).toString('hex');
  consoleSessions.add(session);
  res.setHeader('Set-Cookie', `${consoleCookieName}=${session}; HttpOnly; SameSite=Strict; Path=/`);
  sendOk(res, { authenticated: true });
});
app.post('/console/logout', (req, res) => {
  if (!consoleLocalRequest(req)) {
    sendErr(res, 403, 'CONSOLE_ORIGIN_FORBIDDEN', 'Console requires a local Host and Origin');
    return;
  }
  const sameOrigin = req.get('origin') !== undefined
    ? req.get('origin') === `http://${req.get('host')}`
    : req.get('sec-fetch-site') === 'same-origin';
  if (!sameOrigin) {
    sendErr(res, 403, 'CONSOLE_ORIGIN_FORBIDDEN', 'Console logout requires same-origin requests');
    return;
  }
  const cookie = (req.get('cookie') || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${consoleCookieName}=`))
    ?.slice(consoleCookieName.length + 1);
  if (cookie) consoleSessions.delete(cookie);
  res.setHeader('Set-Cookie', `${consoleCookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  sendOk(res, { authenticated: false });
});

app.use(express.json({ limit: '4mb', strict: false }));
app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if ((req.path === '/api/mcp/messages' || req.path === '/api/mcp' || req.path === '/api/mcp/sse') && error instanceof SyntaxError) {
    res.json(rpcError(null, -32700, 'Parse error'));
    return;
  }
  next(error);
});

function sendOk(res: express.Response, data: unknown, extra?: Record<string, unknown>) {
  res.json({
    ok: true,
    ...extra,
    data,
    meta: { timestamp: new Date().toISOString() },
  });
}

function sendErr(res: express.Response, status: number, code: string, message: string) {
  res.status(status).json({
    ok: false,
    error: { code, message },
  });
}

type PendingImport = {
  kind: 'server' | 'skill';
  payload: Record<string, unknown>;
  registryPackage?: {
    registryType: string;
    serverName?: string;
    ownershipField?: string;
    identifier?: string;
    version?: string;
    fileSha256?: string;
  };
};

const pendingImports = new Map<string, PendingImport>();

function slugifyImportName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'imported';
}

function extractImportText(raw: string): string {
  const trimmed = raw.trim();
  const fences = trimmed.matchAll(/```(?:json|jsonc|mcp\.json)?\s*\n([\s\S]*?)```/gi);
  let firstValidJson: string | undefined;
  for (const fence of fences) {
    const inner = fence[1].trim();
    try {
      const parsed = JSON.parse(inner);
      if (!firstValidJson) firstValidJson = inner;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        (isServerConfig(parsed) || parsed.mcpServers || parsed.servers)
      ) {
        return inner;
      }
    } catch {
      // Ignore non-JSON fenced blocks and continue scanning.
    }
  }
  if (firstValidJson && !trimmed.startsWith('---')) {
    return firstValidJson;
  }
  return trimmed;
}

function isServerConfig(value: unknown): value is Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const cfg = value as Record<string, unknown>;
  return typeof cfg.command === 'string' || typeof cfg.url === 'string' || typeof cfg.endpoint === 'string';
}

function requiredSecretNames(env: Record<string, unknown>, headers: Record<string, unknown>): string[] {
  const names: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && !value.startsWith('vault://') && /(TOKEN|KEY|SECRET|PASSWORD|DSN)/i.test(key)) {
      names.push(key.toUpperCase().replace(/[^A-Z0-9_]/g, '_'));
    }
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string' && !value.includes('vault://') && /authorization|token|api[-_]?key/i.test(key)) {
      const name = key.toUpperCase().replace(/[^A-Z0-9]/g, '_').replace(/^_+|_+$/g, '_');
      names.push(name.endsWith('_TOKEN') ? name : `${name}_TOKEN`);
    }
  }
  return names;
}

function parseImportMaterial(material: string) {
  const text = extractImportText(material);
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }

  // Support standard MCP Registry server.json manifests (e.g. upstash/context7 server.json)
  if (
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    typeof parsed.name === 'string' &&
    (Array.isArray(parsed.remotes) || Array.isArray(parsed.packages)) &&
    !isServerConfig(parsed) &&
    !parsed.mcpServers &&
    !parsed.servers
  ) {
    try {
      parsed = JSON.parse(materialFromRegistryEntry(parsed));
    } catch {
      // Keep original parsed object if server.json lacks installable remotes/packages
    }
  }

  let rawName: string | undefined;
  let cfg: Record<string, any> | undefined;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (isServerConfig(parsed)) {
      rawName = typeof parsed.name === 'string' ? parsed.name : 'imported-server';
      cfg = parsed;
    } else {
      for (const candidate of [parsed.mcpServers, parsed.servers, parsed]) {
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
        const entry = Object.entries(candidate).find(([, value]) => isServerConfig(value));
        if (entry) {
          rawName = entry[0];
          cfg = entry[1] as Record<string, any>;
          break;
        }
      }
    }
  }

  if (rawName && cfg) {
    const url = cfg.url || cfg.endpoint;
    const command = cfg.command;
    if (typeof (url || command) !== 'string' || !(url || command).trim()) {
      throw new Error('物料缺少 MCP 启动命令或远程地址。');
    }
    const env = { ...(cfg.env || {}) };
    const headers = { ...(cfg.headers || {}) };
    const optionalEnvVars = Array.isArray(cfg._optionalEnvVars)
      ? (cfg._optionalEnvVars as Array<{ name: string; description?: string; defaultVaultKey: string }>)
      : [];
    const vaultRefSet = new Set<string>();
    for (const val of [...Object.values(env), ...Object.values(headers)]) {
      if (typeof val !== 'string') continue;
      const m = val.match(/vault:\/\/([A-Z0-9_]+)/g);
      if (m) m.forEach((token) => vaultRefSet.add(token));
    }
    const name = slugifyImportName(rawName);
    const protocol = url ? (cfg.transport === 'sse' || cfg.type === 'sse' ? 'sse' : 'http') : 'stdio';
    return {
      kind: 'server' as const,
      payload: {
        name,
        protocol,
        commandOrUrl: url || command,
        args: Array.isArray(cfg.args) ? cfg.args : [],
        env,
        headers,
        allowPrivateNetwork: cfg.allowPrivateNetwork === true,
        defaultMode: 'pinned' as const,
        connectOnStart: Boolean(url),
      },
      preview: {
        name,
        protocol,
        commandOrUrl: url || command,
        args: Array.isArray(cfg.args) ? cfg.args : [],
        envVarNames: Object.keys(env),
        requiredSecretNames: requiredSecretNames(env, headers),
        vaultRefs: Array.from(vaultRefSet),
        ...(optionalEnvVars.length ? { optionalEnvVars } : {}),
        requiresCustomCommandApproval: protocol === 'stdio' && stdioRequiresCustomCommandApproval(String(command)),
        requiresCommandTrust: protocol === 'stdio' && stdioRequiresCommandTrust(String(command), Array.isArray(cfg.args) ? cfg.args : []),
      },
    };
  }

  const files = Array.isArray(parsed?.files) ? parsed.files : undefined;
  const bundledSkill = files?.find((file: any) => file.path === 'SKILL.md')?.content;
  const skill = typeof parsed?.skillMarkdown === 'string'
    ? parsed.skillMarkdown
    : typeof bundledSkill === 'string'
      ? bundledSkill
      : text.trimStart().startsWith('---')
        ? text.trimStart()
        : undefined;
  if (skill) {
    const fm = parseSkillFrontmatter(skill);
    const skillFiles = files || [{ path: 'SKILL.md', content: skill }];
    const id = slugifyImportName(String(fm.name || 'imported-skill'));
    return {
      kind: 'skill' as const,
      payload: {
        id,
        version: fm.version,
        summary: fm.description,
        skillMarkdown: skill,
        files: skillFiles,
        sourceType: 'package' as const,
      },
      preview: {
        name: fm.name || id,
        kind: 'skill',
        files: skillFiles.map((file: any) => ({
          path: file.path,
          sizeBytes: Buffer.byteLength(String(file.content || '')),
        })),
      },
    };
  }

  throw new Error('请提供有效的 mcp.json 物料，或包含 SKILL.md 的 Skill 包。');
}

function registryPackageFromEntry(raw: unknown): PendingImport['registryPackage'] {
  const entry = (raw as any)?.server || raw || {};
  const pkg = Array.isArray(entry.packages) ? entry.packages[0] : undefined;
  if (!pkg) return undefined;
  return {
    registryType: String(pkg.registryType || ''),
    serverName: typeof entry.name === 'string' ? entry.name : undefined,
    ownershipField: pkg.registryType === 'npm' ? 'mcpName' : pkg.registryType === 'pypi' ? 'mcp-name' : undefined,
    identifier: typeof pkg.identifier === 'string' ? pkg.identifier : undefined,
    version: typeof pkg.version === 'string' ? pkg.version : typeof entry.version === 'string' ? entry.version : undefined,
    fileSha256: typeof pkg.fileSha256 === 'string' ? pkg.fileSha256 : undefined,
  };
}

function isMcpServerNameChar(char: string) {
  return /[A-Za-z0-9._/-]/.test(char);
}

/** Official Registry containsMCPNameToken / isMCPNameBoundary: "mcp-name: " + name, then end of content, a non-name char, or "-->" / "--!>". */
function descriptionHasMcpNameToken(description: string, serverName: string) {
  const token = `mcp-name: ${serverName}`;
  let searchFrom = 0;
  while (searchFrom <= description.length) {
    const idx = description.indexOf(token, searchFrom);
    if (idx < 0) return false;
    const rest = description.slice(idx + token.length);
    if (rest === '' || !isMcpServerNameChar(rest[0]!) || rest.startsWith('-->') || rest.startsWith('--!>')) return true;
    searchFrom = idx + 1;
  }
  return false;
}

async function verifyRegistryOwnership(pkg: NonNullable<PendingImport['registryPackage']>) {
  if (!pkg.serverName) throw new Error('Registry package ownership requires a server name.');
  // Always the official public registry base (injectable in tests). Never the entry's registryBaseUrl.
  const npm = pkg.registryType === 'npm';
  const base = npm
    ? process.env.TOOLBOX_NPM_METADATA_URL || 'https://registry.npmjs.org'
    : process.env.TOOLBOX_PYPI_METADATA_URL || 'https://pypi.org';
  const suffix = npm
    ? `${encodeURIComponent(pkg.identifier!)}/${encodeURIComponent(pkg.version!)}`
    : `pypi/${encodeURIComponent(pkg.identifier!)}/${encodeURIComponent(pkg.version!)}/json`;
  const url = `${base.replace(/\/$/, '')}/${suffix}`;
  const policy = { allowPrivateNetwork: process.env.TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE === 'true' };
  await validateOutboundUrl(url, policy);
  const response = await guardedFetch(url, { headers: { accept: 'application/json' } }, policy);
  if (!response.ok) throw new Error('Cannot retrieve pinned package ownership metadata.');
  const metadata = await response.json() as any;
  if (npm) {
    // npm's version endpoint returns that version's package.json, not a search listing or abbreviated packument.
    if (typeof metadata?.mcpName !== 'string' || metadata.mcpName !== pkg.serverName) {
      throw new Error('Package mcpName does not match the Registry server name.');
    }
  } else {
    const description = metadata?.info?.description;
    if (typeof description !== 'string' || !descriptionHasMcpNameToken(description, pkg.serverName)) {
      throw new Error('Package mcp-name does not match the Registry server name.');
    }
  }
}

function materialFromRegistryEntry(raw: unknown): string {
  const entry = (raw as any)?.server || raw || {};
  const remote = Array.isArray(entry.remotes) ? entry.remotes[0] : undefined;
  const pkg = Array.isArray(entry.packages) ? entry.packages[0] : undefined;
  const endpoint = remote?.url || entry.url;
  const transport = remote?.type === 'sse' || entry.transport === 'sse' ? 'sse' : entry.transport;
  const env: Record<string, string> = {};
  const optionalEnvVars: Array<{ name: string; description?: string; defaultVaultKey: string }> = [];
  for (const item of Array.isArray(pkg?.environmentVariables) ? pkg.environmentVariables : []) {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
    const rawVal = typeof item.value === 'string' ? item.value.trim() : '';
    const vaultKey = item.name.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    if (rawVal) {
      env[item.name] = rawVal;
    } else if (item.isRequired === true) {
      env[item.name] = `vault://${vaultKey}`;
    } else if (item.isSecret || /(TOKEN|KEY|SECRET|PASSWORD|DSN|AUTH)/i.test(item.name)) {
      optionalEnvVars.push({
        name: item.name,
        description: typeof item.description === 'string' ? item.description : undefined,
        defaultVaultKey: vaultKey,
      });
    } else {
      env[item.name] = '';
    }
  }
  const name = entry.name || entry.title || 'registry-server';
  const headers: Record<string, string> = {};
  if (Array.isArray(remote?.headers)) {
    for (const h of remote.headers) {
      if (!h || typeof h.name !== 'string' || !h.name.trim()) continue;
      if (h.value && typeof h.value === 'string') {
        headers[h.name] = h.value;
      } else if (h.isRequired !== false && (h.isSecret || /authorization|token|api[-_]?key/i.test(h.name))) {
        const isGithub = String(endpoint || name).toLowerCase().includes('github');
        const vaultKey = isGithub
          ? 'GITHUB_PERSONAL_TOKEN'
          : `${slugifyImportName(String(name)).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_TOKEN`;
        headers[h.name] = h.name.toLowerCase() === 'authorization' ? `Bearer vault://${vaultKey}` : `vault://${vaultKey}`;
      }
    }
  }
  if (endpoint) {
    return JSON.stringify({
      mcpServers: {
        [name]: {
          url: endpoint,
          transport,
          env,
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(optionalEnvVars.length ? { _optionalEnvVars: optionalEnvVars } : {}),
          allowPrivateNetwork: entry.allowPrivateNetwork === true,
        },
      },
    });
  }
  if (!pkg) throw new Error('Registry entry contains no installable package or remote.');
  const registryType = String(pkg?.registryType || '');
  const identifier = typeof pkg?.identifier === 'string' ? pkg.identifier : '';
  const version = typeof pkg?.version === 'string' ? pkg.version : typeof entry.version === 'string' ? entry.version : '';
  const packageArguments = (pkg?.packageArguments || []).map((item: any) => (typeof item === 'string' ? item : item?.value)).filter(Boolean);
  let command = 'node';
  let args: string[] = [];
  if (registryType === 'npm') {
    command = 'npx';
    args = ['-y', `${identifier}${version ? `@${version}` : ''}`, ...packageArguments];
  } else if (registryType === 'pypi') {
    command = 'uvx';
    args = [`${identifier}${version ? `==${version}` : ''}`, ...packageArguments];
  }
  return JSON.stringify({
    mcpServers: {
      [name]: {
        command,
        args,
        env,
        ...(optionalEnvVars.length ? { _optionalEnvVars: optionalEnvVars } : {}),
      },
    },
  });
}

function safeZipEntries(archive: Buffer): Map<string, Buffer> {
  const minEocd = Math.max(0, archive.length - 65_557);
  let eocd = -1;
  for (let offset = archive.length - 22; offset >= minEocd; offset--) {
    if (archive.readUInt32LE(offset) === 0x06054b50 && offset + 22 + archive.readUInt16LE(offset + 20) === archive.length) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error('MCPB artifact is not a valid ZIP archive.');
  if (archive.readUInt16LE(eocd + 4) !== 0 || archive.readUInt16LE(eocd + 6) !== 0 || archive.readUInt16LE(eocd + 8) !== archive.readUInt16LE(eocd + 10)) {
    throw new Error('Multi-disk MCPB ZIP archives are not supported.');
  }
  const count = archive.readUInt16LE(eocd + 10);
  const directorySize = archive.readUInt32LE(eocd + 12);
  let cursor = archive.readUInt32LE(eocd + 16);
  if (count === 0xffff || directorySize === 0xffffffff || cursor === 0xffffffff || cursor + directorySize > eocd) {
    throw new Error('MCPB ZIP64 archives are not supported.');
  }
  if (count > 1000) throw new Error('MCPB archive contains too many files.');
  const files = new Map<string, Buffer>();
  const directoryStart = cursor;
  let totalBytes = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > archive.length || archive.readUInt32LE(cursor) !== 0x02014b50) throw new Error('MCPB archive has an invalid ZIP directory.');
    const flags = archive.readUInt16LE(cursor + 8);
    const method = archive.readUInt16LE(cursor + 10);
    const crc = archive.readUInt32LE(cursor + 16);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const uncompressedSize = archive.readUInt32LE(cursor + 24);
    const filenameLength = archive.readUInt16LE(cursor + 28);
    const extraLength = archive.readUInt16LE(cursor + 30);
    const commentLength = archive.readUInt16LE(cursor + 32);
    const externalAttributes = archive.readUInt32LE(cursor + 38);
    const localOffset = archive.readUInt32LE(cursor + 42);
    const filename = archive.subarray(cursor + 46, cursor + 46 + filenameLength).toString('utf8');
    cursor += 46 + filenameLength + extraLength + commentLength;
    if (flags & 1) throw new Error('Encrypted MCPB archives are not supported.');
    const unixMode = externalAttributes >>> 16;
    const fileType = unixMode & 0xf000;
    if (fileType === 0xa000 || (fileType && fileType !== 0x8000 && fileType !== 0x4000)) throw new Error('MCPB archive contains an unsupported file type.');
    const normalized = filename.replace(/\\/g, '/');
    if (!normalized || normalized.includes('\0') || normalized.startsWith('/') || /^[a-z]:/i.test(normalized) || normalized.split('/').some(part => part === '..' || part === '.')) {
      if (normalized.endsWith('/')) continue;
      throw new Error('MCPB archive contains an unsafe path.');
    }
    if (normalized.endsWith('/')) continue;
    if (files.has(normalized)) throw new Error('MCPB archive contains duplicate paths.');
    if (uncompressedSize > 25 * 1024 * 1024 || (totalBytes += uncompressedSize) > 100 * 1024 * 1024) throw new Error('MCPB archive is too large.');
    if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('MCPB archive has an invalid file entry.');
    const localNameLength = archive.readUInt16LE(localOffset + 26);
    const localExtraLength = archive.readUInt16LE(localOffset + 28);
    if (archive.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8') !== filename) throw new Error('MCPB archive has inconsistent file names.');
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    if (dataOffset + compressedSize > archive.length) throw new Error('MCPB archive has a truncated file entry.');
    const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
    let contents: Buffer;
    if (method === 0) contents = Buffer.from(compressed);
    else if (method === 8) contents = zlib.inflateRawSync(compressed, { maxOutputLength: 25 * 1024 * 1024 });
    else throw new Error('MCPB archive uses an unsupported compression method.');
    if (contents.length !== uncompressedSize || crc32(contents) !== crc) throw new Error('MCPB archive failed its ZIP integrity check.');
    files.set(normalized, contents);
  }
  if (cursor !== directoryStart + directorySize) throw new Error('MCPB archive has an invalid ZIP directory size.');
  return files;
}

function crc32(data: Buffer): number {
  const table = crc32Table;
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (crc >>> 8) ^ table[(crc ^ byte) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const crc32Table = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

async function installRegistryMcpb(pending: PendingImport, approvals: { trustedCommand: boolean; allowCustomCommand: boolean }) {
  const pkg = pending.registryPackage;
  if (!pkg?.identifier) throw new Error('MCPB package is missing its artifact URL.');
  if (!pkg.fileSha256 || !/^[a-f0-9]{64}$/i.test(pkg.fileSha256)) throw new Error('MCPB package is missing a valid fileSha256; confirmation was rejected.');
  const allowPrivateNetwork = process.env.TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE === 'true';
  await validateOutboundUrl(pkg.identifier, { allowPrivateNetwork });
  const response = await guardedFetch(pkg.identifier, { headers: { 'user-agent': 'Agent-Toolbox' } }, { allowPrivateNetwork });
  if (!response.ok) throw new Error(`MCPB artifact download failed (${response.status}).`);
  const artifact = Buffer.from(await response.arrayBuffer());
  const actualHash = crypto.createHash('sha256').update(artifact).digest('hex');
  if (actualHash.toLowerCase() !== pkg.fileSha256.toLowerCase()) throw new Error('MCPB artifact fileSha256 mismatch; confirmation was rejected.');

  const files = safeZipEntries(artifact);
  const manifestBytes = files.get('manifest.json');
  if (!manifestBytes) throw new Error('MCPB artifact does not contain manifest.json.');
  let manifest: any;
  try { manifest = JSON.parse(manifestBytes.toString('utf8')); }
  catch { throw new Error('MCPB artifact contains an invalid manifest.json.'); }
  const config = manifest?.server?.mcp_config;
  if (!config || typeof config.command !== 'string' || (config.args !== undefined && !Array.isArray(config.args))) throw new Error('MCPB manifest does not declare a supported server command.');
  const basePayload = pending.payload;
  const packageRoot = path.join(path.dirname(path.resolve(process.env.TOOLBOX_DATA_FILE || './data/gateway-state.json')), 'mcpb');
  const installDir = path.join(packageRoot, `${String(basePayload.name)}-${crypto.randomUUID()}`);
  fs.mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(packageRoot).isSymbolicLink()) throw new Error('MCPB install path must not be a symbolic link.');
  fs.mkdirSync(installDir, { mode: 0o700 });
  let registeredServerId: string | undefined;
  try {
    for (const [relativePath, contents] of files) {
      const target = path.resolve(installDir, relativePath);
      if (!target.startsWith(`${installDir}${path.sep}`)) throw new Error('MCPB archive contains an unsafe path.');
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, contents, { mode: 0o600, flag: 'wx' });
    }
    const args = (config.args || []).map((arg: unknown) => String(arg).replaceAll('${__dirname}', installDir));
    const env = Object.fromEntries(Object.entries(config.env || {}).map(([key, value]) => [key, String(value ?? '').replaceAll('${__dirname}', installDir)]));
    const result = gatewayStore.addServer({
      name: String(basePayload.name), protocol: 'stdio', commandOrUrl: config.command,
      args, env, cwd: installDir, defaultMode: 'pinned', connectOnStart: false,
      trustedCommand: approvals.trustedCommand, allowCustomCommand: approvals.allowCustomCommand, approvedByUser: true,
      sourceType: 'mcpb',
      sourceLabel: pkg.serverName || String(basePayload.name),
      initialToolDesc: `通过已校验的 MCPB 包导入 ${String(basePayload.name)} 服务能力`,
    });
    if (result.error) throw new Error(result.error);
    registeredServerId = result.server?.id;
    if (result.server) await gatewayStore.refreshMcpTools(result.server.id, { force: true });
    return result;
  } catch (error) {
    if (registeredServerId) {
      try { gatewayStore.deleteServer(registeredServerId); } catch { /* Continue removing the extracted artifact. */ }
    }
    fs.rmSync(installDir, { recursive: true, force: true });
    try { fs.rmdirSync(packageRoot); } catch { /* Keep other verified packages. */ }
    throw error;
  }
}

function getGitHubVaultToken(): string | undefined {
  return gatewayStore.getVaultToken(['GITHUB_PERSONAL_TOKEN', 'GITHUB_TOKEN', 'GITHUB_SYNC_PAT']);
}

async function readRemoteMaterial(repoUrl: string, allowPrivateNetwork: boolean): Promise<string> {
  const suppliedUrl = repoUrl.trim();
  const githubBlob = suppliedUrl.match(
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/blob\/([^/]+)\/(.+)$/i
  );
  const githubRepo = suppliedUrl.match(
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/tree\/([^/]+)\/?)?\/?$/i
  );

  if (githubBlob || githubRepo) {
    const apiBase = (process.env.TOOLBOX_GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
    const allowGithubPrivate = allowPrivateNetwork || process.env.TOOLBOX_GITHUB_ALLOW_PRIVATE === 'true';
    await validateOutboundUrl(apiBase, { allowPrivateNetwork: allowGithubPrivate });
    const githubToken = getGitHubVaultToken();
    const configuredCustomApi = process.env.TOOLBOX_GITHUB_API_URL?.replace(/\/$/, '');
    const isTrustedApi = apiBase === 'https://api.github.com' || (Boolean(configuredCustomApi) && apiBase === configuredCustomApi);
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': 'Agent-Toolbox',
      ...(githubToken && isTrustedApi ? { authorization: `Bearer ${githubToken}` } : {}),
    };

    const fetchRepoFile = async (owner: string, repo: string, filePath: string, ref?: string): Promise<string | null> => {
      const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
      const refSuffix = ref ? `?ref=${encodeURIComponent(ref)}` : '';
      const fileUrl = `${apiBase}/repos/${owner}/${repo}/contents/${encodedPath}${refSuffix}`;
      const response = await guardedFetch(fileUrl, { headers }, { allowPrivateNetwork: allowGithubPrivate });
      if (!response.ok) return null;
      const body = await response.json() as { content?: string; encoding?: string };
      if (body.encoding === 'base64' && body.content) {
        return Buffer.from(body.content.replace(/\n/g, ''), 'base64').toString('utf8');
      }
      return null;
    };

    if (githubBlob) {
      const [, owner, repo, ref, filePath] = githubBlob;
      const content = await fetchRepoFile(owner, repo, filePath, ref);
      if (content !== null) return content;
      throw new Error(`仓库文件未找到：${filePath}`);
    }

    if (githubRepo) {
      const [, owner, repo, ref] = githubRepo;
      const candidates = [
        'mcp.json',
        '.mcp.json',
        'server.json',
        '.cursor-plugin/mcp.json',
        '.claude-plugin/mcp.json',
        'SKILL.md',
      ];
      for (const file of candidates) {
        const content = await fetchRepoFile(owner, repo, file, ref);
        if (content !== null) return content;
      }
      const readme = await fetchRepoFile(owner, repo, 'README.md', ref);
      if (readme !== null) {
        try {
          parseImportMaterial(readme);
          return readme;
        } catch {
          // README has no parseable mcpServers or SKILL.md block
        }
      }
      throw new Error('仓库中未找到 mcp.json、server.json、SKILL.md 或可解析的 MCP 配置片段。');
    }
  }

  await validateOutboundUrl(suppliedUrl, { allowPrivateNetwork });
  const response = await guardedFetch(suppliedUrl, {
    headers: { 'user-agent': 'Agent-Toolbox' },
  }, { allowPrivateNetwork });
  if (!response.ok) throw new Error(`仓库物料请求失败（${response.status}）。`);
  return response.text();
}

function buildSkillPreviewFromBundle(
  bundle: Awaited<ReturnType<typeof fetchGitHubSkillBundles>>['bundles'][number],
  existingSkills: ReturnType<typeof gatewayStore.getSnapshot>['skills']
) {
  const existing = existingSkills.find((s) => s.id === bundle.id);
  return {
    name: bundle.name,
    id: bundle.id,
    version: bundle.version,
    summary: bundle.summary,
    kind: 'skill' as const,
    hasScripts: bundle.hasScripts,
    scriptPaths: bundle.scriptPaths,
    alreadyImported: Boolean(existing),
    existingVersion: existing?.version,
    remoteSource: bundle.remoteSource,
    files: bundle.files.map((file) => ({
      path: file.path,
      category: classifySkillFile(file.path).category,
      sizeBytes: file.sizeBytes,
    })),
  };
}

app.post('/api/v1/import-assistant/preview', async (req, res) => {
  try {
    const allowPrivateNetwork = req.body?.allowPrivateNetwork === true;
    let material = typeof req.body?.material === 'string' ? req.body.material : '';
    let registryPackage: PendingImport['registryPackage'];
    if (req.body?.registryEntry) {
      material = materialFromRegistryEntry(req.body.registryEntry);
      const entry = (req.body.registryEntry as any)?.server || req.body.registryEntry;
      const remote = Array.isArray(entry?.remotes) ? entry.remotes[0] : undefined;
      if (!remote?.url && !entry?.url) registryPackage = registryPackageFromEntry(req.body.registryEntry);
    } else if (req.body?.repoUrl) {
      const repoUrl = String(req.body.repoUrl).trim();
      const parsedGh = parseGitHubRepoUrl(repoUrl);
      const githubToken = getGitHubVaultToken();
      const existingSkills = gatewayStore.getSnapshot().skills;

      // Direct GitHub Skill directory or SKILL.md blob URL: pull full directory bundle directly
      if (parsedGh && (parsedGh.subdir || (parsedGh.blobPath && /skill\.md$/i.test(parsedGh.blobPath)))) {
        const scan = await scanGitHubRepoSkills(repoUrl, {
          allowPrivateNetwork,
          githubToken,
          existingSkills,
        });
        if (scan.candidates.length === 1) {
          const fetched = await fetchGitHubSkillBundles(repoUrl, [scan.candidates[0].subdir], {
            ref: scan.ref,
            allowPrivateNetwork,
            githubToken,
          });
          const bundle = fetched.bundles[0];
          const confirmationId = crypto.randomUUID();
          pendingImports.set(confirmationId, {
            kind: 'skill',
            payload: {
              id: bundle.id,
              version: bundle.version,
              summary: bundle.summary,
              skillMarkdown: bundle.skillMarkdown,
              files: bundle.files.map((f) => ({ path: f.path, content: f.content })),
              sourceType: 'git-repo',
              sourcePath: bundle.sourcePath,
              remoteSource: bundle.remoteSource,
              lastSyncedAt: new Date().toISOString(),
            },
          });
          sendOk(res, { confirmationId, preview: buildSkillPreviewFromBundle(bundle, existingSkills) });
          return;
        }
        sendOk(res, {
          confirmationId: null,
          preview: {
            kind: 'skill-collection',
            repo: scan.repo,
            repoUrl: scan.repoUrl,
            ref: scan.ref,
            commitSha: scan.commitSha,
            candidates: scan.candidates,
          },
        });
        return;
      }

      try {
        material = await readRemoteMaterial(repoUrl, allowPrivateNetwork);
      } catch (remoteErr) {
        if (!parsedGh) throw remoteErr;
        // Fallback: scan entire GitHub repository for Skill packages (.claude/skills, .agents/skills, skills/, etc.)
        let scan: Awaited<ReturnType<typeof scanGitHubRepoSkills>>;
        try {
          scan = await scanGitHubRepoSkills(repoUrl, {
            allowPrivateNetwork,
            githubToken,
            existingSkills,
          });
        } catch {
          throw remoteErr;
        }
        if (scan.candidates.length === 1) {
          const fetched = await fetchGitHubSkillBundles(repoUrl, [scan.candidates[0].subdir], {
            ref: scan.ref,
            allowPrivateNetwork,
            githubToken,
          });
          const bundle = fetched.bundles[0];
          const confirmationId = crypto.randomUUID();
          pendingImports.set(confirmationId, {
            kind: 'skill',
            payload: {
              id: bundle.id,
              version: bundle.version,
              summary: bundle.summary,
              skillMarkdown: bundle.skillMarkdown,
              files: bundle.files.map((f) => ({ path: f.path, content: f.content })),
              sourceType: 'git-repo',
              sourcePath: bundle.sourcePath,
              remoteSource: bundle.remoteSource,
              lastSyncedAt: new Date().toISOString(),
            },
          });
          sendOk(res, { confirmationId, preview: buildSkillPreviewFromBundle(bundle, existingSkills) });
          return;
        }
        sendOk(res, {
          confirmationId: null,
          preview: {
            kind: 'skill-collection',
            repo: scan.repo,
            repoUrl: scan.repoUrl,
            ref: scan.ref,
            commitSha: scan.commitSha,
            candidates: scan.candidates,
          },
        });
        return;
      }
    }
    const parsed = parseImportMaterial(material);
    const previewData = parsed.preview as Record<string, unknown>;
    if (parsed.kind === 'skill' && req.body?.repoUrl) {
      // If readRemoteMaterial hit root SKILL.md on a GitHub repo, upgrade to full directory bundle if tree API is available
      const repoUrl = String(req.body.repoUrl).trim();
      if (parseGitHubRepoUrl(repoUrl)) {
        try {
          const githubToken = getGitHubVaultToken();
          const existingSkills = gatewayStore.getSnapshot().skills;
          const scan = await scanGitHubRepoSkills(repoUrl, { allowPrivateNetwork, githubToken, existingSkills });
          if (scan.candidates.length === 1) {
            const fetched = await fetchGitHubSkillBundles(repoUrl, [scan.candidates[0].subdir], {
              ref: scan.ref,
              allowPrivateNetwork,
              githubToken,
            });
            const bundle = fetched.bundles[0];
            const confirmationId = crypto.randomUUID();
            pendingImports.set(confirmationId, {
              kind: 'skill',
              payload: {
                id: bundle.id,
                version: bundle.version,
                summary: bundle.summary,
                skillMarkdown: bundle.skillMarkdown,
                files: bundle.files.map((f) => ({ path: f.path, content: f.content })),
                sourceType: 'git-repo',
                sourcePath: bundle.sourcePath,
                remoteSource: bundle.remoteSource,
                lastSyncedAt: new Date().toISOString(),
              },
            });
            sendOk(res, { confirmationId, preview: buildSkillPreviewFromBundle(bundle, existingSkills) });
            return;
          }
        } catch {
          // Keep single SKILL.md fallback if tree API is unavailable
        }
      }
    }
    if (registryPackage && parsed.kind === 'server') {
      previewData.registryPackage = { ...registryPackage };
    }
    if (parsed.kind === 'server') {
      const serverPayload = parsed.payload as Record<string, unknown>;
      if (req.body?.registryEntry) {
        const entry = (req.body.registryEntry as any)?.server || req.body.registryEntry;
        serverPayload.sourceType = 'registry';
        serverPayload.sourceLabel = typeof entry?.name === 'string' ? entry.name : '官方 Registry';
      } else if (req.body?.repoUrl) {
        const rawRepoUrl = String(req.body.repoUrl).trim();
        const gh = parseGitHubRepoUrl(rawRepoUrl);
        serverPayload.sourceType = 'git-repo';
        serverPayload.sourceLabel = gh ? `${gh.owner}/${gh.repo}` : rawRepoUrl;
      } else {
        serverPayload.sourceType = 'json-import';
        serverPayload.sourceLabel = '粘贴配置导入';
      }
    }
    if (parsed.kind === 'server' && parsed.payload.protocol !== 'stdio') {
      await validateOutboundUrl(String(parsed.payload.commandOrUrl), {
        allowPrivateNetwork: parsed.payload.allowPrivateNetwork === true,
      });
    }
    const confirmationId = crypto.randomUUID();
    pendingImports.set(confirmationId, { kind: parsed.kind, payload: parsed.payload, registryPackage });
    sendOk(res, { confirmationId, preview: previewData });
  } catch (error) {
    sendErr(res, 400, 'IMPORT_PREVIEW_FAILED', (error as Error).message);
  }
});

app.get('/api/v1/registry/search', async (req, res) => {
  try {
    const base = process.env.TOOLBOX_MCP_REGISTRY_URL || 'https://registry.modelcontextprotocol.io';
    const allowPrivateNetwork = process.env.TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE === 'true';
    await validateOutboundUrl(base, { allowPrivateNetwork });
    const url = new URL('/v0/servers', base.endsWith('/') ? base : `${base}/`);
    url.searchParams.set('search', String(req.query.q || ''));
    const response = await guardedFetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'Agent-Toolbox' },
    }, { allowPrivateNetwork });
    if (!response.ok) throw new Error(`Registry request failed (${response.status}).`);
    const body = await response.json() as any;
    sendOk(res, (body.servers || body.results || []).map((item: any) => item.server || item));
  } catch {
    sendErr(res, 502, 'REGISTRY_UNAVAILABLE', 'MCP Registry 不可用，或该地址被出站 URL 策略拒绝。');
  }
});

app.post('/api/v1/import-assistant/:id/confirm', async (req, res) => {
  const pending = pendingImports.get(req.params.id);
  if (!pending) {
    sendErr(res, 404, 'IMPORT_NOT_FOUND', '导入预览已过期或已经确认。');
    return;
  }
  let result: any;
  if (pending.kind === 'server') {
    const approvals = { trustedCommand: req.body?.trustedCommand === true, allowCustomCommand: req.body?.allowCustomCommand === true };
    try {
      if (pending.registryPackage) {
        const pkg = pending.registryPackage;
        if (pkg.registryType === 'mcpb') {
          result = await installRegistryMcpb(pending, approvals);
        } else if (pkg.registryType === 'npm' || pkg.registryType === 'pypi') {
          if (!pkg.identifier || !pkg.version) throw new Error(`${pkg.registryType} Registry package requires an identifier and version to install safely.`);
          const validIdentifier = pkg.registryType === 'npm'
            ? /^(?:@[a-z0-9._~-]+\/)?[a-z0-9][a-z0-9._~-]*$/i.test(pkg.identifier)
            : /^[a-z0-9][a-z0-9._-]*$/i.test(pkg.identifier);
          const validVersion = pkg.registryType === 'npm'
            ? /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i.test(pkg.version)
            : /^\d+(?:[.!+_-][0-9a-z]+)*(?:\.[0-9a-z]+)*$/i.test(pkg.version);
          if (!validIdentifier || !validVersion) throw new Error(`${pkg.registryType} Registry package identifier or version is invalid.`);
          const pinnedIdentifier = pkg.registryType === 'npm' ? `${pkg.identifier}@${pkg.version}` : `${pkg.identifier}==${pkg.version}`;
          const expectedCommand = pkg.registryType === 'npm' ? 'npx' : 'uvx';
          const expectedArgs = Array.isArray(pending.payload.args) ? pending.payload.args as string[] : [];
          const validPlan = pkg.registryType === 'npm' ? expectedArgs[0] === '-y' && expectedArgs[1] === pinnedIdentifier : expectedArgs[0] === pinnedIdentifier;
          if (pending.payload.commandOrUrl !== expectedCommand || !validPlan) {
            throw new Error('Registry package install plan is invalid.');
          }
          await verifyRegistryOwnership(pkg);
          result = gatewayStore.addServer({ ...pending.payload, ...approvals, approvedByUser: true } as any);
          if (result.server) await gatewayStore.refreshMcpTools(result.server.id, { force: true });
        } else if (pkg.registryType === 'oci') {
          throw new Error('OCI Registry packages cannot be installed safely by this gateway.');
        } else if (pkg.registryType === 'nuget' || pkg.registryType === 'cargo') {
          throw new Error(`${pkg.registryType} Registry packages cannot be installed safely with the current stdio command allowlist.`);
        } else {
          throw new Error(`Registry package type "${pkg.registryType || 'unknown'}" cannot be installed safely.`);
        }
      } else {
        const selectedOptional = Array.isArray(req.body?.selectedOptionalEnvKeys)
          ? (req.body.selectedOptionalEnvKeys as unknown[]).map((k) => String(k).trim()).filter(Boolean)
          : [];
        const baseEnv = { ...((pending.payload.env as Record<string, string>) || {}) };
        for (const optName of selectedOptional) {
          const vaultKey = optName.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
          if (/^[A-Z0-9_]+$/.test(vaultKey) && !baseEnv[optName]) {
            baseEnv[optName] = `vault://${vaultKey}`;
          }
        }
        const payload = { ...pending.payload, env: baseEnv, ...approvals, approvedByUser: true };
        result = gatewayStore.addServer(payload as any);
        if (result.server) await gatewayStore.refreshMcpTools(result.server.id, { force: true });
      }
    } catch (error) {
      sendErr(res, 400, 'IMPORT_CONFIRM_FAILED', (error as Error).message);
      return;
    }
  } else {
    result = gatewayStore.createSkill({
      ...(pending.payload as any),
      overwrite: req.body?.overwrite === true,
    });
  }
  if (result.error) {
    sendErr(res, 400, 'IMPORT_CONFIRM_FAILED', result.error);
    return;
  }
  pendingImports.delete(req.params.id);
  sendOk(res, gatewayStore.getSnapshot(), pending.kind === 'server' ? { serverId: result.server?.id } : { skillId: result.skill?.id });
});

/* ---------- Health ---------- */
app.get('/health', (_req, res) => {
  const metrics = gatewayStore.getMetrics();
  res.json({
    status: 'ok',
    mode: 'agent-toolbox-gateway',
    metrics,
    docsCount: countWorkspaceDocs(DOCS_DIR),
  });
});

/* ---------- Agent-Toolbox Gateway REST API (/api/v1/*) ---------- */
app.get('/api/v1/settings/mcp-instructions', (_req, res) => {
  sendOk(res, gatewayStore.getMcpInstructionsSetting());
});

app.put('/api/v1/settings/mcp-instructions', (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'instructions')
    || (body.instructions !== null && typeof body.instructions !== 'string')) {
    sendErr(res, 400, 'INVALID_MCP_INSTRUCTIONS', 'instructions 必须是字符串或 null，且不能包含其他字段。');
    return;
  }
  sendOk(res, gatewayStore.setMcpInstructions(body.instructions));
});

app.get('/api/v1/settings/visibility', (_req, res) => {
  sendOk(res, gatewayStore.getVisibility());
});

app.put('/api/v1/settings/visibility', (req, res) => {
  const patch = req.body;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.entries(patch).some(([key, value]) =>
    !['showDemo', 'showFixtures'].includes(key) || typeof value !== 'boolean'
  )) {
    sendErr(res, 400, 'INVALID_VISIBILITY', 'showDemo 和 showFixtures 必须是布尔值。');
    return;
  }
  sendOk(res, gatewayStore.setVisibility(patch));
});

app.get('/api/v1/state', (_req, res) => {
  sendOk(res, gatewayStore.getSnapshot());
});

function parseAuditQueryFilter(req: express.Request) {
  const str = (val: unknown) => (typeof val === 'string' && val.trim() ? val.trim() : undefined);
  const bool = (val: unknown): boolean | undefined => {
    if (typeof val !== 'string') return undefined;
    const norm = val.trim().toLowerCase();
    if (norm === 'true' || norm === '1') return true;
    if (norm === 'false' || norm === '0') return false;
    return undefined;
  };
  const num = (val: unknown) => {
    if (typeof val !== 'string' || !val.trim()) return undefined;
    const parsed = Number(val);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const rawScope = str(req.query.scope)?.toLowerCase();
  const scope =
    rawScope === 'business' || rawScope === 'all' || rawScope === 'protocol'
      ? (rawScope as 'business' | 'all' | 'protocol')
      : undefined;
  return {
    scope,
    onlyBusiness: bool(req.query.onlyBusiness),
    includeProtocol: bool(req.query.includeProtocol),
    bot: str(req.query.bot),
    host: str(req.query.host),
    outcome: str(req.query.outcome),
    tool: str(req.query.tool),
    server: str(req.query.server),
    category: str(req.query.category),
    search: str(req.query.q) || str(req.query.search),
    from: str(req.query.from),
    to: str(req.query.to),
    limit: num(req.query.limit),
    offset: num(req.query.offset),
  };
}

app.get('/api/v1/audit', (req, res) => {
  sendOk(res, gatewayStore.queryAuditLogs(parseAuditQueryFilter(req)));
});

app.get('/api/v1/audit/export', (req, res) => {
  const rawFormat = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'json';
  if (rawFormat !== 'json' && rawFormat !== 'jsonl' && rawFormat !== 'csv') {
    sendErr(res, 400, 'INVALID_EXPORT_FORMAT', 'format 必须是 json、jsonl 或 csv。');
    return;
  }
  const { content } = gatewayStore.exportAuditLogs(parseAuditQueryFilter(req), rawFormat);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const ext = rawFormat;
  const contentType =
    rawFormat === 'csv'
      ? 'text/csv; charset=utf-8'
      : rawFormat === 'jsonl'
      ? 'application/x-ndjson; charset=utf-8'
      : 'application/json; charset=utf-8';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="agent-toolbox-audit-${stamp}.${ext}"`);
  res.send(content);
});

app.get('/api/v1/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ timestamp: new Date().toISOString() })}\n\n`);

  const onEvent = (evt: { type: string; timestamp: string; payload: unknown }) => {
    res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
  };

  gatewayStore.events.on('gateway-event', onEvent);
  const keepalive = setInterval(() => {
    res.write(': keepalive\n\n');
  }, 25000);

  req.on('close', () => {
    clearInterval(keepalive);
    gatewayStore.events.off('gateway-event', onEvent);
  });
});

app.post('/api/v1/hosts', (req, res) => {
  const { name, scope, transport } = req.body || {};
  if (typeof name !== 'string' || !name.trim()) {
    sendErr(res, 400, 'INVALID_HOST', '请填写宿主名称。');
    return;
  }
  const safeScope: HostScope = ['full', 'audit', 'min'].includes(scope) ? scope : 'audit';
  const safeTransport: 'stdio' | 'sse' = transport === 'sse' ? 'sse' : 'stdio';
  const result = gatewayStore.addHost({ name, scope: safeScope, transport: safeTransport });
  if (result.error) {
    sendErr(res, 400, 'HOST_CREATE_FAILED', result.error);
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), { hostId: result.host?.id });
});

app.delete('/api/v1/hosts/:id', (req, res) => {
  const result = gatewayStore.deleteHost(req.params.id);
  if (!result.ok) {
    sendErr(res, 400, 'HOST_DELETE_FAILED', result.error || '无法删除宿主。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.get('/api/v1/hosts/codex/status', (req, res) => {
  const targetPlatform: CodexTargetPlatform | undefined =
    typeof req.query?.targetPlatform === 'string'
      ? normalizeTargetPlatform(req.query.targetPlatform)
      : undefined;
  const wslDistro = typeof req.query?.wslDistro === 'string' && req.query.wslDistro.trim()
    ? req.query.wslDistro.trim()
    : undefined;
  const serverIds = gatewayStore.getSnapshot().servers.map((s) => s.id);
  const status = getCodexIntegrationStatus({
    port: PORT,
    gatewayServerIds: serverIds,
    workspaceRoot: ROOT_DIR,
    targetPlatform,
    wslDistro,
  });
  sendOk(res, status);
});

app.post('/api/v1/hosts/codex/install', (req, res) => {
  const transport = req.body?.transport === 'http' ? 'http' : 'stdio';
  const targetPlatform =
    typeof req.body?.targetPlatform === 'string'
      ? normalizeTargetPlatform(req.body.targetPlatform)
      : undefined;
  const wslDistro =
    typeof req.body?.wslDistro === 'string' && req.body.wslDistro.trim()
      ? req.body.wslDistro.trim()
      : undefined;

  const installResult = installAgentToolboxToCodex({
    transport,
    port: PORT,
    workspaceRoot: ROOT_DIR,
    targetPlatform,
    wslDistro,
  });
  if (!installResult.ok) {
    sendErr(res, 400, 'CODEX_INSTALL_FAILED', installResult.error || '写入 Codex 配置失败。');
    return;
  }
  const serverIds = gatewayStore.getSnapshot().servers.map((s) => s.id);
  const status = getCodexIntegrationStatus({
    port: PORT,
    gatewayServerIds: serverIds,
    workspaceRoot: ROOT_DIR,
    targetPlatform,
    wslDistro,
  });
  sendOk(res, status, { installResult });
});

app.post('/api/v1/hosts/codex/uninstall', (req, res) => {
  const targetPlatform =
    typeof req.body?.targetPlatform === 'string'
      ? normalizeTargetPlatform(req.body.targetPlatform)
      : undefined;
  const wslDistro =
    typeof req.body?.wslDistro === 'string' && req.body.wslDistro.trim()
      ? req.body.wslDistro.trim()
      : undefined;

  const uninstallResult = uninstallAgentToolboxFromCodex({ targetPlatform, wslDistro });
  if (!uninstallResult.ok) {
    sendErr(res, 400, 'CODEX_UNINSTALL_FAILED', uninstallResult.error || '移除 Codex 配置失败。');
    return;
  }
  const serverIds = gatewayStore.getSnapshot().servers.map((s) => s.id);
  const status = getCodexIntegrationStatus({
    port: PORT,
    gatewayServerIds: serverIds,
    workspaceRoot: ROOT_DIR,
    targetPlatform,
    wslDistro,
  });
  sendOk(res, status, { uninstallResult });
});

app.post('/api/v1/hosts/codex/import-servers', async (req, res) => {
  const namesFilter = Array.isArray(req.body?.names)
    ? new Set((req.body.names as unknown[]).map((n) => String(n)))
    : null;
  const defaultMode: ExposureMode = req.body?.defaultMode === 'pinned' ? 'pinned' : 'lazy';
  const targetPlatform =
    typeof req.body?.targetPlatform === 'string'
      ? normalizeTargetPlatform(req.body.targetPlatform)
      : undefined;
  const wslDistro =
    typeof req.body?.wslDistro === 'string' && req.body.wslDistro.trim()
      ? req.body.wslDistro.trim()
      : undefined;

  const candidates = readRawCodexServersForImport({ targetPlatform, wslDistro });
  const addedIds: string[] = [];
  const skippedIds: string[] = [];

  for (const srv of candidates) {
    if (namesFilter && !namesFilter.has(srv.name)) continue;
    const cleanId = srv.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!cleanId) {
      skippedIds.push(srv.name);
      continue;
    }
    if (srv.transport === 'http') {
      try { await validateOutboundUrl(srv.url || ''); } catch { skippedIds.push(srv.name); continue; }
    }
    const created = gatewayStore.addServer({
      name: cleanId,
      protocol: srv.transport === 'http' ? 'http' : 'stdio',
      commandOrUrl: srv.url || srv.command || '',
      args: srv.args,
      env: Object.keys(srv.env).length ? srv.env : undefined,
      headers: Object.keys(srv.httpHeaders).length ? srv.httpHeaders : undefined,
      defaultMode,
      sourceType: 'agent-host',
      sourceLabel: 'Codex CLI',
      initialToolDesc: `从 Codex config.toml 导入的 ${srv.name} 服务`,
    });
    if (created.server) {
      addedIds.push(created.server.id);
    } else {
      skippedIds.push(srv.name);
    }
  }

  const serverIds = gatewayStore.getSnapshot().servers.map((s) => s.id);
  const codexStatus = getCodexIntegrationStatus({
    port: PORT,
    gatewayServerIds: serverIds,
    workspaceRoot: ROOT_DIR,
    targetPlatform,
    wslDistro,
  });
  sendOk(res, gatewayStore.getSnapshot(), { addedIds, skippedIds, codexStatus });
});

app.patch('/api/v1/hosts/:id/scope', (req, res) => {
  const scope = req.body?.scope as HostScope;
  if (!['full', 'audit', 'min'].includes(scope)) {
    sendErr(res, 400, 'INVALID_SCOPE', '无效的权限作用域，仅支持 full / audit / min。');
    return;
  }
  const updated = gatewayStore.updateHostScope(req.params.id, scope);
  if (!updated) {
    sendErr(res, 404, 'HOST_NOT_FOUND', '未找到指定的 Agent 宿主。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.patch('/api/v1/middleware/:id', (req, res) => {
  const id = req.params.id as MiddlewareId;
  const { enabled, config } = req.body || {};
  if (!['vault', 'quarantine', 'hitl', 'redact', 'budget'].includes(id)) {
    sendErr(res, 400, 'INVALID_MIDDLEWARE', '无效的中间件标识。');
    return;
  }
  if (typeof enabled !== 'boolean' && (!config || typeof config !== 'object')) {
    sendErr(res, 400, 'INVALID_MIDDLEWARE', '请提供开关状态或配置参数。');
    return;
  }
  if (typeof enabled === 'boolean') {
    gatewayStore.toggleMiddleware(id, enabled);
  }
  if (config && typeof config === 'object') {
    const next: { maxTokensPerTurn?: number; secretResponseMode?: 'redact' | 'reject' } = {};
    if (typeof config.maxTokensPerTurn === 'number') next.maxTokensPerTurn = config.maxTokensPerTurn;
    if (config.secretResponseMode === 'redact' || config.secretResponseMode === 'reject') next.secretResponseMode = config.secretResponseMode;
    if (next.maxTokensPerTurn !== undefined || next.secretResponseMode !== undefined) gatewayStore.updateMiddlewareConfig(id, next);
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/servers/import-json', async (req, res) => {
  const { rawJson, defaultMode, trustedCommand, allowCustomCommand } = req.body || {};
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    sendErr(res, 400, 'INVALID_JSON', '请粘贴标准 mcp.json 内容。');
    return;
  }
  const mode: ExposureMode = defaultMode === 'pinned' ? 'pinned' : 'lazy';
  try {
    const parsed = JSON.parse(rawJson);
    for (const cfg of Object.values(parsed.mcpServers || parsed) as any[]) {
      if (cfg && typeof cfg.url === 'string') await validateOutboundUrl(cfg.url, { allowPrivateNetwork: cfg.allowPrivateNetwork === true });
    }
  } catch (error) { sendErr(res, 400, 'MCP_JSON_IMPORT_FAILED', (error as Error).message); return; }
  const approvals = {
    trustedCommand: trustedCommand === true,
    allowCustomCommand: allowCustomCommand === true,
  };
  const result = gatewayStore.importMcpJson(rawJson, mode, true, approvals);
  if (result.error) {
    sendErr(res, 400, 'MCP_JSON_IMPORT_FAILED', result.error);
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), {
    addedIds: result.addedIds,
    skippedIds: result.skippedIds,
  });
});

const ALLOWED_SERVER_SOURCE_TYPES: McpServerSourceType[] = [
  'builtin',
  'git-repo',
  'registry',
  'agent-host',
  'json-import',
  'manual',
  'mcpb',
];

function sanitizeServerSourceType(raw: unknown): McpServerSourceType | undefined {
  return typeof raw === 'string' && ALLOWED_SERVER_SOURCE_TYPES.includes(raw as McpServerSourceType)
    ? (raw as McpServerSourceType)
    : undefined;
}

app.post('/api/v1/servers', async (req, res) => {
  const { name, protocol, commandOrUrl, cwd, args, env, headers, defaultMode, secretRef, connectOnStart, allowPrivateNetwork, initialToolName, initialToolDesc, trustedCommand, allowCustomCommand, sourceType, sourceLabel, sourceGroup } =
    req.body || {};
  if (typeof name !== 'string' || !name.trim()) {
    sendErr(res, 400, 'INVALID_NAME', '请填写 MCP Server 命名空间名称。');
    return;
  }
  if (!['stdio', 'sse', 'http'].includes(protocol)) {
    sendErr(res, 400, 'INVALID_PROTOCOL', '传输协议仅支持 stdio / sse / http。');
    return;
  }
  if (typeof commandOrUrl !== 'string' || !commandOrUrl.trim()) {
    sendErr(res, 400, 'INVALID_ENDPOINT', '请填写启动命令或远程接入地址。');
    return;
  }
  const mode: ExposureMode = defaultMode === 'pinned' ? 'pinned' : 'lazy';
  if (protocol !== 'stdio') {
    try { await validateOutboundUrl(commandOrUrl, { allowPrivateNetwork: allowPrivateNetwork === true }); } catch (error) { sendErr(res, 400, 'INVALID_ENDPOINT', (error as Error).message); return; }
  }
  const result = gatewayStore.addServer({
    name,
    allowPrivateNetwork: allowPrivateNetwork === true,
    protocol: protocol as TransportProtocol,
    commandOrUrl,
    cwd: typeof cwd === 'string' ? cwd : undefined,
    args: Array.isArray(args) ? args.map(String) : undefined,
    env: env && typeof env === 'object' && !Array.isArray(env) ? env : undefined,
    headers: headers && typeof headers === 'object' && !Array.isArray(headers) ? headers : undefined,
    defaultMode: mode,
    secretRef: typeof secretRef === 'string' ? secretRef : undefined,
    connectOnStart: typeof connectOnStart === 'boolean' ? connectOnStart : undefined,
    initialToolName: typeof initialToolName === 'string' ? initialToolName : undefined,
    initialToolDesc: typeof initialToolDesc === 'string' ? initialToolDesc : undefined,
    trustedCommand: trustedCommand === true,
    allowCustomCommand: allowCustomCommand === true,
    approvedByUser: true,
    sourceType: sanitizeServerSourceType(sourceType) || 'manual',
    sourceLabel: typeof sourceLabel === 'string' ? sourceLabel : undefined,
    sourceGroup: typeof sourceGroup === 'string' ? sourceGroup : undefined,
  });
  if (result.error) {
    sendErr(res, 400, 'SERVER_CREATE_FAILED', result.error);
    return;
  }
  if (result.server?.protocol === 'stdio' && result.server.connectOnStart !== false) {
    await gatewayStore.refreshMcpTools(result.server.id, { force: true });
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/servers/batch', async (req, res) => {
  const serverIds = Array.isArray(req.body?.serverIds)
    ? req.body.serverIds.map((id: unknown) => String(id).trim()).filter(Boolean)
    : [];
  const action = req.body?.action;
  if (serverIds.length === 0) {
    sendErr(res, 400, 'INVALID_BATCH', '请至少选择一个 MCP Server。');
    return;
  }
  if (!['enable', 'disable', 'set-tools-mode', 'update-meta', 'delete'].includes(action)) {
    sendErr(res, 400, 'INVALID_BATCH_ACTION', '不支持的批量操作类型。');
    return;
  }

  let affectedCount = 0;
  if (action === 'set-tools-mode') {
    const mode = req.body?.mode;
    if (mode !== 'pinned' && mode !== 'lazy') {
      sendErr(res, 400, 'INVALID_MODE', '加载方式仅支持 pinned 或 lazy。');
      return;
    }
    for (const id of serverIds) {
      if (gatewayStore.setServerToolsMode(id, mode)) affectedCount += 1;
    }
  } else if (action === 'enable' || action === 'disable') {
    const enabled = action === 'enable';
    for (const id of serverIds) {
      const resUpdate = gatewayStore.updateServer(id, { enabled });
      if (!resUpdate.error) {
        affectedCount += 1;
        if (enabled && resUpdate.server?.connectOnStart !== false) {
          await gatewayStore.refreshMcpTools(id, { force: true });
        }
      }
    }
  } else if (action === 'update-meta') {
    const sourceType = sanitizeServerSourceType(req.body?.sourceType);
    const sourceLabel = typeof req.body?.sourceLabel === 'string' ? req.body.sourceLabel : undefined;
    const sourceGroup = typeof req.body?.sourceGroup === 'string' ? req.body.sourceGroup : undefined;
    for (const id of serverIds) {
      const resUpdate = gatewayStore.updateServer(id, { sourceType, sourceLabel, sourceGroup });
      if (!resUpdate.error) affectedCount += 1;
    }
  } else if (action === 'delete') {
    for (const id of serverIds) {
      if (gatewayStore.deleteServer(id)) affectedCount += 1;
    }
  }

  sendOk(res, gatewayStore.getSnapshot(), { affectedCount });
});

app.post('/api/v1/tools/batch', (req, res) => {
  const toolNames = Array.isArray(req.body?.toolNames)
    ? req.body.toolNames.map((n: unknown) => String(n).trim()).filter(Boolean)
    : [];
  const { mode, hitl } = req.body || {};
  if (toolNames.length === 0) {
    sendErr(res, 400, 'INVALID_BATCH', '请至少选择一个工具。');
    return;
  }
  const patch: { mode?: ExposureMode; hitl?: boolean } = {};
  if (mode !== undefined) {
    if (mode !== 'pinned' && mode !== 'lazy') {
      sendErr(res, 400, 'INVALID_MODE', '加载方式仅支持 pinned 或 lazy。');
      return;
    }
    patch.mode = mode;
  }
  if (hitl !== undefined) {
    if (typeof hitl !== 'boolean') {
      sendErr(res, 400, 'INVALID_HITL', 'HITL 开关必须为布尔值。');
      return;
    }
    patch.hitl = hitl;
  }
  let affectedCount = 0;
  for (const name of toolNames) {
    if (gatewayStore.updateTool(name, patch)) affectedCount += 1;
  }
  sendOk(res, gatewayStore.getSnapshot(), { affectedCount });
});

app.patch('/api/v1/servers/:id', async (req, res) => {
  const { protocol, commandOrUrl, cwd, args, env, headers, enabled, secretRef, allowPrivateNetwork, trustedCommand, allowCustomCommand, sourceType, sourceLabel, sourceGroup } = req.body || {};
  const current = gatewayStore.getSnapshot().servers.find(server => server.id === req.params.id);
  if (current && (protocol || current.protocol) !== 'stdio') {
    try { await validateOutboundUrl(commandOrUrl || current.commandOrUrl, { allowPrivateNetwork: typeof allowPrivateNetwork === 'boolean' ? allowPrivateNetwork : current.allowPrivateNetwork }); } catch (error) { sendErr(res, 400, 'INVALID_ENDPOINT', (error as Error).message); return; }
  }
  const result = gatewayStore.updateServer(req.params.id, {
    allowPrivateNetwork: typeof allowPrivateNetwork === 'boolean' ? allowPrivateNetwork : undefined,
    protocol: ['stdio', 'sse', 'http'].includes(protocol) ? (protocol as TransportProtocol) : undefined,
    commandOrUrl: typeof commandOrUrl === 'string' ? commandOrUrl : undefined,
    cwd: typeof cwd === 'string' ? cwd : undefined,
    args: Array.isArray(args) ? args.map(String) : undefined,
    env: env && typeof env === 'object' && !Array.isArray(env) ? env : undefined,
    headers: headers && typeof headers === 'object' && !Array.isArray(headers) ? headers : undefined,
    enabled: typeof enabled === 'boolean' ? enabled : undefined,
    secretRef: typeof secretRef === 'string' ? secretRef : undefined,
    trustedCommand: typeof trustedCommand === 'boolean' ? trustedCommand : undefined,
    allowCustomCommand: typeof allowCustomCommand === 'boolean' ? allowCustomCommand : undefined,
    sourceType: sanitizeServerSourceType(sourceType),
    sourceLabel: typeof sourceLabel === 'string' ? sourceLabel : undefined,
    sourceGroup: typeof sourceGroup === 'string' ? sourceGroup : undefined,
    approvedByUser: true,
  });
  if (result.error) {
    const status = result.error.includes('未找到') ? 404 : 400;
    sendErr(res, status, 'SERVER_UPDATE_FAILED', result.error);
    return;
  }
  if (
    result.server &&
    result.server.enabled &&
    result.server.connectOnStart !== false &&
    (enabled === true || protocol !== undefined || commandOrUrl !== undefined || args !== undefined || env !== undefined || headers !== undefined || secretRef !== undefined)
  ) {
    await gatewayStore.refreshMcpTools(result.server.id, { force: true });
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.delete('/api/v1/servers/:id', (req, res) => {
  const ok = gatewayStore.deleteServer(req.params.id);
  if (!ok) {
    sendErr(res, 404, 'SERVER_NOT_FOUND', '未找到指定的 MCP Server。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.patch('/api/v1/servers/:id/tools-mode', (req, res) => {
  const mode = req.body?.mode;
  if (mode !== 'pinned' && mode !== 'lazy') {
    sendErr(res, 400, 'INVALID_MODE', '加载方式仅支持 pinned 或 lazy。');
    return;
  }
  const updated = gatewayStore.setServerToolsMode(req.params.id, mode);
  if (!updated) {
    sendErr(res, 404, 'SERVER_NOT_FOUND', '未找到指定的 MCP Server。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/servers/:id/ping', async (req, res) => {
  const result = await gatewayStore.syncRealServer(req.params.id, { force: true });
  if (!result.server) {
    sendErr(res, 404, 'SERVER_NOT_FOUND', result.error || '未找到指定的 MCP Server。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), {
    syncOk: result.ok,
    discoveredCount: result.discoveredCount ?? result.server.tools.length,
    syncError: result.error,
  });
});

app.patch('/api/v1/tools/:toolName', (req, res) => {
  const { mode, hitl } = req.body || {};
  const patch: { mode?: ExposureMode; hitl?: boolean } = {};
  if (mode !== undefined) {
    if (mode !== 'pinned' && mode !== 'lazy') {
      sendErr(res, 400, 'INVALID_MODE', '加载方式仅支持 pinned 或 lazy。');
      return;
    }
    patch.mode = mode;
  }
  if (hitl !== undefined) {
    if (typeof hitl !== 'boolean') {
      sendErr(res, 400, 'INVALID_HITL', 'HITL 开关必须为布尔值。');
      return;
    }
    patch.hitl = hitl;
  }
  const updated = gatewayStore.updateTool(req.params.toolName, patch);
  if (!updated) {
    sendErr(res, 404, 'TOOL_NOT_FOUND', '未找到指定工具。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/quarantine/:serverId/resolve', async (req, res) => {
  const action = req.body?.action;
  if (action !== 'rollback' && action !== 'trust') {
    sendErr(res, 400, 'INVALID_ACTION', '仅支持 rollback 或 trust 处置动作。');
    return;
  }
  const resolved = await gatewayStore.resolveQuarantine(req.params.serverId, action);
  if (!resolved.server) {
    sendErr(res, 404, 'SERVER_NOT_FOUND', '未找到待处置的隔离服务。');
    return;
  }
  if (resolved.conflict) {
    res.status(409).json({ error: resolved.error || 'live schema still differs from lock' });
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/quarantine/simulate', (req, res) => {
  try {
    gatewayStore.assertDemoEnabled();
  } catch {
    sendErr(res, 403, 'DEMO_DISABLED', '演示数据已关闭。');
    return;
  }
  const serverId = typeof req.body?.serverId === 'string' ? req.body.serverId : 'scraper';
  gatewayStore.simulateQuarantine(serverId);
  sendOk(res, gatewayStore.getSnapshot());
});

app.get('/api/v1/skills/workspace-candidates', (_req, res) => {
  sendOk(res, listWorkspaceSkillCandidates(ROOT_DIR, gatewayStore.getSnapshot().skills));
});

app.get('/api/v1/skills/local-candidates', (req, res) => {
  const rawOrigins = typeof req.query.origins === 'string'
    ? req.query.origins.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const validOrigins: SkillHostOrigin[] = [
    'workspace-skills',
    'workspace-claude',
    'workspace-agents',
    'user-claude',
    'user-codex',
    'user-agents',
  ];
  const filteredOrigins = rawOrigins.filter((o): o is SkillHostOrigin =>
    validOrigins.includes(o as SkillHostOrigin)
  );
  sendOk(
    res,
    listLocalSkillCandidates(
      ROOT_DIR,
      gatewayStore.getSnapshot().skills,
      filteredOrigins.length > 0 ? filteredOrigins : undefined
    )
  );
});

app.post('/api/v1/skills/import-directory', (req, res) => {
  const { relativeDir, id, version, summary, toolName, overwrite } = req.body || {};
  if (typeof relativeDir !== 'string' || !relativeDir.trim()) {
    sendErr(res, 400, 'INVALID_DIRECTORY', '请指定要导入的工作区 Skill 目录路径。');
    return;
  }
  const read = readSkillDirectoryFromRoot(SKILLS_DIR, relativeDir, 'skills/');
  if (read.error || !read.files || !read.relativeDir) {
    sendErr(res, 400, 'DIRECTORY_READ_FAILED', read.error || '无法读取工作区 Skill 目录。');
    return;
  }
  const entryFile = read.files.find((f) => f.path === 'SKILL.md');
  const fm = entryFile ? parseSkillFrontmatter(entryFile.content) : {};
  const derivedId = (
    (typeof id === 'string' && id.trim()) ||
    fm.name ||
    read.relativeDir.split('/').pop() ||
    'workspace-skill'
  )
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const result = gatewayStore.createSkill({
    id: derivedId,
    version: typeof version === 'string' && version.trim() ? version : fm.version,
    summary: typeof summary === 'string' && summary.trim() ? summary : fm.description,
    skillMarkdown: entryFile?.content,
    toolName: typeof toolName === 'string' ? toolName : undefined,
    files: read.files.map((f) => ({ path: f.path, content: f.content })),
    sourceType: 'workspace',
    sourcePath: `skills/${read.relativeDir}`,
    hostSource: {
      origin: 'workspace-skills',
      originLabel: '工作区 skills/',
      relativeDir: read.relativeDir,
      displayPath: `skills/${read.relativeDir}`,
    },
    lastSyncedAt: new Date().toISOString(),
    overwrite: overwrite === true,
  });
  if (result.error) {
    sendErr(res, 400, 'SKILL_IMPORT_FAILED', result.error);
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), { skillId: result.skill?.id });
});

app.post('/api/v1/skills/import-local', (req, res) => {
  const rawItems = Array.isArray(req.body?.items)
    ? req.body.items
    : req.body?.origin && req.body?.relativeDir
      ? [req.body]
      : [];
  if (rawItems.length === 0) {
    sendErr(res, 400, 'INVALID_LOCAL_IMPORT', '请选择至少一个本机或工作区 Skill 目录。');
    return;
  }
  const overwrite = req.body?.overwrite === true;
  const validOrigins = new Set<SkillHostOrigin>([
    'workspace-skills',
    'workspace-claude',
    'workspace-agents',
    'user-claude',
    'user-codex',
    'user-agents',
  ]);
  const importedIds: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const item of rawItems) {
    const origin = item?.origin as SkillHostOrigin;
    const relativeDir = typeof item?.relativeDir === 'string' ? item.relativeDir : '';
    if (!validOrigins.has(origin) || !relativeDir.trim()) {
      sendErr(res, 400, 'INVALID_LOCAL_IMPORT', '存在非法的本机 Skill 来源或路径。');
      return;
    }
    const bundle = readLocalSkillBundle(ROOT_DIR, origin, relativeDir);
    if (bundle.error || !bundle.files || !bundle.id) {
      sendErr(res, 400, 'LOCAL_READ_FAILED', bundle.error || '无法读取本机 Skill 目录。');
      return;
    }
    const targetId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : bundle.id;
    const result = gatewayStore.createSkill({
      id: targetId,
      version: bundle.version,
      summary: bundle.summary,
      skillMarkdown: bundle.skillMarkdown,
      files: bundle.files.map((f) => ({ path: f.path, content: f.content })),
      sourceType: origin === 'workspace-skills' ? 'workspace' : 'host-local',
      sourcePath: bundle.displayPath,
      hostSource: bundle.hostSource,
      lastSyncedAt: new Date().toISOString(),
      overwrite: item.overwrite === true || overwrite,
    });
    if (result.error) {
      if (rawItems.length === 1) {
        sendErr(res, 400, 'SKILL_IMPORT_FAILED', result.error);
        return;
      }
      skipped.push({ id: targetId, reason: result.error });
    } else if (result.skill) {
      importedIds.push(result.skill.id);
    }
  }

  if (importedIds.length === 0 && skipped.length > 0) {
    sendErr(res, 400, 'SKILL_IMPORT_FAILED', skipped[0].reason);
    return;
  }

  sendOk(res, gatewayStore.getSnapshot(), { importedIds, skipped });
});

app.post('/api/v1/skills/remote-scan', async (req, res) => {
  const repoUrl = typeof req.body?.repoUrl === 'string' ? req.body.repoUrl.trim() : '';
  if (!repoUrl) {
    sendErr(res, 400, 'INVALID_REPO_URL', '请提供 GitHub 仓库或子目录 URL。');
    return;
  }
  const allowPrivateNetwork = req.body?.allowPrivateNetwork === true;
  try {
    const result = await scanGitHubRepoSkills(repoUrl, {
      allowPrivateNetwork,
      githubToken: getGitHubVaultToken(),
      existingSkills: gatewayStore.getSnapshot().skills,
    });
    sendOk(res, result);
  } catch (error) {
    sendErr(res, 400, 'REMOTE_SCAN_FAILED', (error as Error).message);
  }
});

app.post('/api/v1/skills/import-remote', async (req, res) => {
  const repoUrl = typeof req.body?.repoUrl === 'string' ? req.body.repoUrl.trim() : '';
  const ref = typeof req.body?.ref === 'string' && req.body.ref.trim() ? req.body.ref.trim() : undefined;
  const subdirs = Array.isArray(req.body?.subdirs)
    ? req.body.subdirs.map((s: unknown) => String(s ?? ''))
    : [];
  const allowPrivateNetwork = req.body?.allowPrivateNetwork === true;
  const overwrite = req.body?.overwrite === true;

  if (!repoUrl || subdirs.length === 0) {
    sendErr(res, 400, 'INVALID_REMOTE_IMPORT', '请提供仓库 URL 并至少选择一个 Skill。');
    return;
  }

  try {
    const fetched = await fetchGitHubSkillBundles(repoUrl, subdirs, {
      ref,
      allowPrivateNetwork,
      githubToken: getGitHubVaultToken(),
    });
    const importedIds: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    const syncedAt = new Date().toISOString();

    for (const bundle of fetched.bundles) {
      const result = gatewayStore.createSkill({
        id: bundle.id,
        version: bundle.version,
        summary: bundle.summary,
        skillMarkdown: bundle.skillMarkdown,
        files: bundle.files.map((f) => ({ path: f.path, content: f.content })),
        sourceType: 'git-repo',
        sourcePath: bundle.sourcePath,
        remoteSource: bundle.remoteSource,
        lastSyncedAt: syncedAt,
        overwrite,
      });
      if (result.error) {
        if (fetched.bundles.length === 1) {
          sendErr(res, 400, 'SKILL_IMPORT_FAILED', result.error);
          return;
        }
        skipped.push({ id: bundle.id, reason: result.error });
      } else if (result.skill) {
        importedIds.push(result.skill.id);
      }
    }

    if (importedIds.length === 0 && skipped.length > 0) {
      sendErr(res, 400, 'SKILL_IMPORT_FAILED', skipped[0].reason);
      return;
    }

    sendOk(res, gatewayStore.getSnapshot(), { importedIds, skipped });
  } catch (error) {
    sendErr(res, 400, 'REMOTE_IMPORT_FAILED', (error as Error).message);
  }
});

async function syncSkillById(skillId: string): Promise<{
  skillId: string;
  updated: boolean;
  previousFingerprint: string;
  fingerprint: string;
}> {
  const skill = gatewayStore.getSnapshot().skills.find((s) => s.id === skillId);
  if (!skill) {
    throw Object.assign(new Error('未找到指定 Skill。'), { statusCode: 404, code: 'SKILL_NOT_FOUND' });
  }
  const previousFingerprint = skill.fingerprint;

  if (skill.remoteSource) {
    const { repoUrl, ref, subdir, allowPrivateNetwork } = skill.remoteSource;
    const fetched = await fetchGitHubSkillBundles(repoUrl, [subdir], {
      ref,
      allowPrivateNetwork: Boolean(allowPrivateNetwork),
      githubToken: getGitHubVaultToken(),
    });
    const bundle = fetched.bundles[0];
    if (!bundle) {
      throw new Error('远端仓库中已找不到该 Skill 目录。');
    }
    const result = gatewayStore.createSkill({
      id: skill.id,
      version: bundle.version,
      summary: bundle.summary,
      skillMarkdown: bundle.skillMarkdown,
      files: bundle.files.map((f) => ({ path: f.path, content: f.content })),
      sourceType: 'git-repo',
      sourcePath: bundle.sourcePath,
      remoteSource: bundle.remoteSource,
      lastSyncedAt: new Date().toISOString(),
      overwrite: true,
    });
    if (result.error || !result.skill) {
      throw new Error(result.error || '同步更新失败。');
    }
    return {
      skillId: result.skill.id,
      updated: result.skill.fingerprint !== previousFingerprint,
      previousFingerprint,
      fingerprint: result.skill.fingerprint,
    };
  }

  if (skill.hostSource) {
    const bundle = readLocalSkillBundle(
      ROOT_DIR,
      skill.hostSource.origin,
      skill.hostSource.relativeDir
    );
    if (bundle.error || !bundle.files) {
      throw new Error(bundle.error || '无法读取本机来源目录。');
    }
    const result = gatewayStore.createSkill({
      id: skill.id,
      version: bundle.version,
      summary: bundle.summary,
      skillMarkdown: bundle.skillMarkdown,
      files: bundle.files.map((f) => ({ path: f.path, content: f.content })),
      sourceType: skill.sourceType,
      sourcePath: bundle.displayPath,
      hostSource: bundle.hostSource,
      lastSyncedAt: new Date().toISOString(),
      overwrite: true,
    });
    if (result.error || !result.skill) {
      throw new Error(result.error || '同步更新失败。');
    }
    return {
      skillId: result.skill.id,
      updated: result.skill.fingerprint !== previousFingerprint,
      previousFingerprint,
      fingerprint: result.skill.fingerprint,
    };
  }

  throw Object.assign(
    new Error('该 Skill 为手动或本地上传创建，未绑定可同步的仓库或宿主目录。'),
    { code: 'SKILL_NO_UPSTREAM' }
  );
}

app.post('/api/v1/skills/:id/sync', async (req, res) => {
  try {
    const outcome = await syncSkillById(req.params.id);
    sendOk(res, gatewayStore.getSnapshot(), outcome);
  } catch (error: any) {
    sendErr(res, error?.statusCode || 400, error?.code || 'SKILL_SYNC_FAILED', error?.message || '同步失败。');
  }
});

const ALLOWED_SKILL_SOURCE_TYPES: SkillSourceType[] = [
  'builtin',
  'folder-upload',
  'workspace',
  'manual',
  'git-repo',
  'host-local',
  'package',
];

app.post('/api/v1/skills/batch', async (req, res) => {
  const skillIds = Array.isArray(req.body?.skillIds)
    ? req.body.skillIds.map((id: unknown) => String(id).trim()).filter(Boolean)
    : [];
  const action = req.body?.action;
  if (skillIds.length === 0) {
    sendErr(res, 400, 'INVALID_BATCH', '请至少选择一个 Skill。');
    return;
  }
  if (!['mount', 'unmount', 'update-meta', 'delete', 'sync'].includes(action)) {
    sendErr(res, 400, 'INVALID_BATCH_ACTION', '不支持的 Skill 批量操作。');
    return;
  }

  let affectedCount = 0;
  const skipped: Array<{ id: string; reason: string }> = [];

  if (action === 'mount') {
    const host = typeof req.body?.host === 'string' && req.body.host.trim() ? req.body.host.trim() : 'Claude Code';
    for (const id of skillIds) {
      if (gatewayStore.mountSkill(id, host)) affectedCount += 1;
      else skipped.push({ id, reason: '未找到或工具名与已挂载工具冲突' });
    }
  } else if (action === 'unmount') {
    for (const id of skillIds) {
      if (gatewayStore.unmountSkill(id)) affectedCount += 1;
    }
  } else if (action === 'delete') {
    for (const id of skillIds) {
      const del = gatewayStore.deleteSkill(id);
      if (del.ok) affectedCount += 1;
      else skipped.push({ id, reason: del.error || '删除失败' });
    }
  } else if (action === 'update-meta') {
    const rawPatch = req.body?.patch && typeof req.body.patch === 'object' ? req.body.patch : {};
    const safeSourceType =
      typeof rawPatch.sourceType === 'string' && ALLOWED_SKILL_SOURCE_TYPES.includes(rawPatch.sourceType as SkillSourceType)
        ? (rawPatch.sourceType as SkillSourceType)
        : undefined;
    for (const id of skillIds) {
      const updated = gatewayStore.updateSkillMeta(id, {
        version: typeof rawPatch.version === 'string' ? rawPatch.version : undefined,
        summary: typeof rawPatch.summary === 'string' ? rawPatch.summary : undefined,
        sourceType: safeSourceType,
        sourcePath: typeof rawPatch.sourcePath === 'string' ? rawPatch.sourcePath : undefined,
      });
      if (!updated.error) affectedCount += 1;
      else skipped.push({ id, reason: updated.error });
    }
  } else if (action === 'sync') {
    for (const id of skillIds) {
      try {
        await syncSkillById(id);
        affectedCount += 1;
      } catch (err) {
        skipped.push({ id, reason: (err as Error).message });
      }
    }
  }

  sendOk(res, gatewayStore.getSnapshot(), { affectedCount, skipped });
});

app.delete('/api/v1/skills/:id', (req, res) => {
  const result = gatewayStore.deleteSkill(req.params.id);
  if (!result.ok) {
    sendErr(res, 404, 'SKILL_NOT_FOUND', result.error || '未找到指定 Skill。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/skills', (req, res) => {
  const { id, version, summary, skillMarkdown, toolName, files, sourceType, sourcePath, overwrite } = req.body || {};
  const hasFilesArray = Array.isArray(files) && files.length > 0;
  if (typeof id !== 'string' || !id.trim()) {
    sendErr(res, 400, 'INVALID_SKILL', '请填写 Skill 标识名称。');
    return;
  }
  if (!hasFilesArray && (typeof skillMarkdown !== 'string' || !skillMarkdown.trim())) {
    sendErr(res, 400, 'INVALID_SKILL', '请提供 SKILL.md 正文或包含 SKILL.md 的目录文件列表。');
    return;
  }
  const allowedSourceTypes: SkillSourceType[] = [
    'builtin',
    'folder-upload',
    'workspace',
    'manual',
    'git-repo',
    'host-local',
    'package',
  ];
  const safeSourceType: SkillSourceType | undefined =
    typeof sourceType === 'string' && allowedSourceTypes.includes(sourceType as SkillSourceType)
      ? (sourceType as SkillSourceType)
      : undefined;

  const result = gatewayStore.createSkill({
    id,
    version: typeof version === 'string' ? version : undefined,
    summary: typeof summary === 'string' ? summary : undefined,
    skillMarkdown: typeof skillMarkdown === 'string' ? skillMarkdown : undefined,
    toolName: typeof toolName === 'string' ? toolName : undefined,
    files: hasFilesArray ? files : undefined,
    sourceType: safeSourceType,
    sourcePath: typeof sourcePath === 'string' ? sourcePath : undefined,
    overwrite: overwrite === true,
  });
  if (result.error) {
    sendErr(res, 400, 'SKILL_CREATE_FAILED', result.error);
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), { skillId: result.skill?.id });
});

app.put('/api/v1/skills/:id', (req, res) => {
  const markdown = req.body?.skillMarkdown;
  if (typeof markdown !== 'string' || !markdown.trim()) {
    sendErr(res, 400, 'INVALID_MARKDOWN', 'SKILL.md 正文不能为空。');
    return;
  }
  const updated = gatewayStore.updateSkillMarkdown(req.params.id, markdown);
  if (!updated) {
    sendErr(res, 404, 'SKILL_NOT_FOUND', '未找到指定 Skill。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.put('/api/v1/skills/:id/files', (req, res) => {
  const filePath = req.body?.path;
  const content = req.body?.content;
  if (typeof filePath !== 'string' || !filePath.trim() || typeof content !== 'string') {
    sendErr(res, 400, 'INVALID_FILE_PAYLOAD', '请提供有效的文件相对路径与文本内容。');
    return;
  }
  const result = gatewayStore.upsertSkillFile(req.params.id, filePath, content);
  if (result.error) {
    const status = result.error.includes('未找到指定 Skill') ? 404 : 400;
    sendErr(res, status, 'SKILL_FILE_UPDATE_FAILED', result.error);
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), { file: result.file });
});

app.delete('/api/v1/skills/:id/files', (req, res) => {
  const rawPath =
    typeof req.query.path === 'string'
      ? req.query.path
      : typeof req.body?.path === 'string'
      ? req.body.path
      : '';
  if (!rawPath.trim()) {
    sendErr(res, 400, 'INVALID_FILE_PATH', '请指定要删除的文件相对路径。');
    return;
  }
  const result = gatewayStore.deleteSkillFile(req.params.id, rawPath);
  if (result.error) {
    const status = result.error.includes('未找到') ? 404 : 400;
    sendErr(res, status, 'SKILL_FILE_DELETE_FAILED', result.error);
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/skills/:id/mount', (req, res) => {
  const host = typeof req.body?.host === 'string' ? req.body.host : 'Claude Code';
  const mounted = gatewayStore.mountSkill(req.params.id, host);
  if (!mounted) {
    sendErr(res, 404, 'SKILL_NOT_FOUND', '未找到指定 Skill。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/skills/:id/unmount', (req, res) => {
  const unmounted = gatewayStore.unmountSkill(req.params.id);
  if (!unmounted) {
    sendErr(res, 404, 'SKILL_NOT_FOUND', '未找到指定 Skill。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/kb/search', (req, res) => {
  const query = typeof req.body?.query === 'string' ? req.body.query : '';
  sendOk(res, gatewayStore.searchKnowledge(query));
});

app.post('/api/v1/kb/docs', (req, res) => {
  const { filePath, content, sourceType } = req.body || {};
  if (typeof filePath !== 'string' || !filePath.trim() || typeof content !== 'string' || !content.trim()) {
    sendErr(res, 400, 'INVALID_DOC', '请填写文档路径与正文内容。');
    return;
  }
  const safeSource = sourceType === 'upload' || sourceType === 'workspace' ? sourceType : 'manual';
  gatewayStore.addKnowledgeDoc(filePath, content, safeSource);
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/kb/docs/batch', (req, res) => {
  const docs = req.body?.docs;
  if (!Array.isArray(docs) || docs.length === 0) {
    sendErr(res, 400, 'INVALID_BATCH', '请至少上传一个 Markdown 或文本文档。');
    return;
  }
  if (docs.length > 20) {
    sendErr(res, 400, 'TOO_MANY_DOCS', '单次最多批量导入 20 篇文档。');
    return;
  }
  let importedCount = 0;
  for (const item of docs) {
    if (!item || typeof item.filePath !== 'string' || typeof item.content !== 'string') continue;
    if (!item.filePath.trim() || !item.content.trim()) continue;
    if (Buffer.byteLength(item.content, 'utf8') > MAX_WORKSPACE_FILE_BYTES) continue;
    gatewayStore.addKnowledgeDoc(item.filePath, item.content, 'upload');
    importedCount += 1;
  }
  if (importedCount === 0) {
    sendErr(res, 400, 'NO_VALID_DOCS', '未解析到有效的非空文档内容。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), { importedCount });
});

app.post('/api/v1/kb/import-workspace-docs', (_req, res) => {
  if (!fs.existsSync(DOCS_DIR)) {
    sendErr(res, 404, 'DOCS_DIR_NOT_FOUND', '当前工作区不存在 docs/ 目录。');
    return;
  }
  const realDocsRoot = fs.realpathSync(DOCS_DIR);
  const importedFiles: string[] = [];

  for (const relativePath of walkWorkspaceDocs(realDocsRoot)) {
    const filename = path.join(realDocsRoot, relativePath);
    const stat = fs.statSync(filename);
    if (stat.size === 0 || stat.size > MAX_WORKSPACE_FILE_BYTES) continue;
    const buf = fs.readFileSync(filename);
    if (buf.includes(0)) continue;
    const relPath = `docs/${relativePath}`;
    gatewayStore.addKnowledgeDoc(relPath, buf.toString('utf8'), 'workspace');
    importedFiles.push(relPath);
  }

  if (importedFiles.length === 0) {
    sendErr(res, 400, 'NO_DOCS_FOUND', 'docs/ 目录下未发现可索引的 Markdown 文件。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), { importedCount: importedFiles.length, importedFiles });
});

app.put('/api/v1/kb/docs/:id', (req, res) => {
  const content = req.body?.content;
  if (typeof content !== 'string' || !content.trim()) {
    sendErr(res, 400, 'INVALID_DOC', '文档正文不能为空。');
    return;
  }
  const updated = gatewayStore.updateKnowledgeDoc(req.params.id, content);
  if (!updated) {
    sendErr(res, 404, 'DOC_NOT_FOUND', '未找到指定知识库文档。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.delete('/api/v1/kb/docs/:id', (req, res) => {
  const ok = gatewayStore.deleteKnowledgeDoc(req.params.id);
  if (!ok) {
    sendErr(res, 404, 'DOC_NOT_FOUND', '未找到指定知识库文档。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/kb/memories', (req, res) => {
  const { host, topic, content, scope } = req.body || {};
  if (typeof content !== 'string' || !content.trim()) {
    sendErr(res, 400, 'INVALID_MEMORY', '请填写共享记忆正文。');
    return;
  }
  gatewayStore.addMemory(
    typeof host === 'string' ? host : 'Claude Code',
    typeof topic === 'string' ? topic : '工程经验',
    content,
    scope === 'project' ? 'project' : 'global'
  );
  sendOk(res, gatewayStore.getSnapshot());
});

app.patch('/api/v1/kb/memories/:id', (req, res) => {
  const { topic, content, scope } = req.body || {};
  const updated = gatewayStore.updateMemory(req.params.id, {
    topic: typeof topic === 'string' ? topic : undefined,
    content: typeof content === 'string' ? content : undefined,
    scope: scope === 'project' || scope === 'global' ? scope : undefined,
  });
  if (!updated) {
    sendErr(res, 404, 'MEMORY_NOT_FOUND', '未找到对应记忆条目。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.delete('/api/v1/kb/memories/:id', (req, res) => {
  const ok = gatewayStore.deleteMemory(req.params.id);
  if (!ok) {
    sendErr(res, 404, 'MEMORY_NOT_FOUND', '未找到对应记忆条目。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/kb/rebuild', (_req, res) => {
  gatewayStore.rebuildVectorIndex();
  sendOk(res, gatewayStore.getSnapshot());
});

app.put('/api/v1/vault/:key', (req, res) => {
  const { value, serviceName } = req.body || {};
  if (typeof value !== 'string') {
    sendErr(res, 400, 'INVALID_SECRET', '请填写有效的密钥值。');
    return;
  }
  const result = gatewayStore.setVaultSecret(
    req.params.key,
    value,
    typeof serviceName === 'string' ? serviceName : undefined
  );
  if (result.error) {
    sendErr(res, 400, 'VAULT_VALIDATION_ERROR', result.error);
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.delete('/api/v1/vault/:key', (req, res) => {
  const result = gatewayStore.deleteVaultSecret(req.params.key);
  if (!result.ok) {
    sendErr(res, 404, 'VAULT_NOT_FOUND', result.error || '未找到指定密钥。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), { mode: result.mode });
});

app.get('/api/v1/sync/preflight', (_req, res) => {
  sendOk(res, gatewayStore.getPreflight());
});

app.patch('/api/v1/sync/config', (req, res) => {
  const { repo, branch, secretRef } = req.body || {};
  try {
    gatewayStore.updateSyncConfig({
      repo: typeof repo === 'string' ? repo : undefined,
      branch: typeof branch === 'string' ? branch : undefined,
      secretRef: typeof secretRef === 'string' ? secretRef : undefined,
    });
    sendOk(res, gatewayStore.getSnapshot());
  } catch (error) {
    sendErr(res, 400, 'INVALID_SYNC_CONFIG', error instanceof Error ? error.message : 'Invalid sync config.');
  }
});

app.post('/api/v1/sync/pull', async (_req, res) => {
  const result = await gatewayStore.pullFromGitHub();
  if (!result.ok) {
    sendErr(res, 502, 'GITHUB_SYNC_FAILED', result.error || 'GitHub pull failed.');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), { message: result.status, summary: result.summary });
});

app.post('/api/v1/sync/push', async (req, res) => {
  const commitMessage = typeof req.body?.commitMessage === 'string' ? req.body.commitMessage : undefined;
  const result = await gatewayStore.pushToGitHub(commitMessage);
  if (!result.ok) {
    const blocked = !gatewayStore.getPreflight().ready;
    sendErr(res, blocked ? 409 : 502, blocked ? 'PREFLIGHT_BLOCKED' : 'GITHUB_SYNC_FAILED', result.error || '推送前检查未通过。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot(), { commitHash: result.sync.commitHash });
});

app.post('/api/v1/hitl/:id/resolve', (req, res) => {
  const decision = req.body?.decision;
  if (decision !== 'approve' && decision !== 'reject') {
    sendErr(res, 400, 'INVALID_DECISION', '审批动作仅支持 approve 或 reject。');
    return;
  }
  const resolved = gatewayStore.resolveHitlApproval(req.params.id, decision);
  if (!resolved) {
    sendErr(res, 404, 'APPROVAL_NOT_FOUND', '未找到待处理的 HITL 审批单。');
    return;
  }
  sendOk(res, gatewayStore.getSnapshot());
});

app.post('/api/v1/sandbox/rpc', (req, res) => {
  if (!gatewayStore.getVisibility().showDemo) {
    sendErr(res, 403, 'DEMO_DISABLED', '演示数据已关闭。');
    return;
  }
  const { host, stepIndex, method, argumentsObj } = req.body || {};
  const evt = gatewayStore.executeRpc({
    hostName: typeof host === 'string' ? host : 'Claude Code',
    stepIndex: typeof stepIndex === 'number' ? stepIndex : undefined,
    method: typeof method === 'string' ? method : undefined,
    argumentsObj: argumentsObj && typeof argumentsObj === 'object' ? argumentsObj : undefined,
  });
  sendOk(res, gatewayStore.getSnapshot(), { eventId: evt.id });
});

/* ---------- Unified MCP JSON-RPC 2.0 Entrypoint (/api/mcp & /api/mcp/*) ---------- */
function normalizeMcpHostName(name: string): string {
  const normalized = name.trim();
  const key = normalized.toLowerCase().replace(/[\s_]+/g, '-');
  const canonicalNames: Record<string, string> = {
    codex: 'Codex CLI',
    'codex-cli': 'Codex CLI',
    claude: 'Claude Code',
    'claude-code': 'Claude Code',
    antigravity: 'Antigravity',
    opencode: 'OpenCode',
  };
  if (Object.hasOwn(canonicalNames, key)) return canonicalNames[key];
  return key.includes('codex') ? 'Codex CLI' : normalized;
}

function explicitMcpHost(req: express.Request): string | undefined {
  const query = typeof req.query?.host === 'string' ? req.query.host.trim() : '';
  const host = query || req.get('x-toolbox-host')?.trim();
  return host ? normalizeMcpHostName(host) : undefined;
}

const mcpSessions = new McpSessionManager();
const mcpOwner = (req: express.Request): McpSession['owner'] => hasMcpToken(req) ? 'token' : 'anonymous';
const sessionError = (res: express.Response, status: number, message: string) =>
  res.status(status).json(rpcError(null, -32000, message));
const sessionNotFound = (res: express.Response) => sessionError(res, 404, 'Session not found');

function ownsMcpSession(req: express.Request, session: McpSession) {
  const host = explicitMcpHost(req);
  return session.owner === mcpOwner(req) && (host === undefined || host === session.host);
}

interface McpGetStream {
  response: express.Response;
  session?: McpSession;
  bind(session: McpSession): void;
}

interface LegacyMcpStream extends McpGetStream {
  host?: string;
  owner: McpSession['owner'];
  initializing: boolean;
  handshakeTimeout: ReturnType<typeof setTimeout>;
}

const legacyMcpStreams = new Map<string, LegacyMcpStream>();

function openMcpGetStream(response: express.Response, onClose?: () => void): McpGetStream {
  const stream: McpGetStream = {
    response,
    bind(session) {
      stream.session = session;
      session.streams.add(response);
      session.activity = performance.now();
      gatewayStore.recordHostHeartbeat(session.host, { sessionDelta: 1 });
    },
  };
  const keepalive = setInterval(() => {
    if (stream.session) {
      if (mcpSessions.get(stream.session.id) !== stream.session) {
        response.end();
        return;
      }
      stream.session.activity = performance.now();
      gatewayStore.recordHostHeartbeat(stream.session.host);
    }
    response.write(': ping\n\n');
  }, 25000);
  response.once('close', () => {
    clearInterval(keepalive);
    if (stream.session) {
      stream.session.streams.delete(response);
      stream.session.activity = performance.now();
      gatewayStore.recordHostHeartbeat(stream.session.host, { sessionDelta: -1 });
    }
    onClose?.();
  });
  return stream;
}

function openMcpEventResponse(res: express.Response) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();
}

gatewayStore.events.on('gateway-event', ({ type }: { type: string }) => {
  if (['skill.mounted', 'skill.unmounted', 'skill.updated', 'skill.deleted', 'tool.updated', 'host.scope_changed', 'settings.changed',
    'server.added', 'server.updated', 'server.deleted', 'server.disconnected', 'quarantine.detected', 'quarantine.resolved'].includes(type)) {
    mcpSessions.broadcast({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  }
});

function getMcp(req: express.Request, res: express.Response, legacyHandshake: boolean) {
  const id = req.get('mcp-session-id');
  if (id !== undefined) {
    const session = mcpSessions.get(id);
    if (!session || !ownsMcpSession(req, session)) return sessionNotFound(res);
    openMcpGetStream(res).bind(session);
    openMcpEventResponse(res);
    return;
  }
  if (!legacyHandshake) return sessionError(res, 400, 'Missing session ID');

  // Legacy SSE clients need an endpoint before initialize and cannot read the POST session header.
  if (legacyMcpStreams.size >= mcpSessions.capacity) return sessionError(res, 503, 'MCP session capacity reached');
  const streamId = crypto.randomUUID();
  const handshakeTimeout = setTimeout(() => res.end(), 30_000);
  const stream: LegacyMcpStream = Object.assign(openMcpGetStream(res, () => {
    clearTimeout(handshakeTimeout);
    legacyMcpStreams.delete(streamId);
    if (stream.session) mcpSessions.end(stream.session);
  }), { host: explicitMcpHost(req), owner: mcpOwner(req), initializing: false, handshakeTimeout });
  legacyMcpStreams.set(streamId, stream);
  openMcpEventResponse(res);
  const query = new URLSearchParams({ stream: streamId });
  if (stream.host) query.set('host', stream.host);
  res.write(`event: endpoint\ndata: /api/mcp/messages?${query}\n\n`);
}

app.get('/api/mcp', (req, res) => getMcp(req, res, false));
app.get('/api/mcp/sse', (req, res) => getMcp(req, res, true));

async function postMcp(req: express.Request, res: express.Response, streamable: boolean) {
  const id = req.get('mcp-session-id');
  const requestedHost = explicitMcpHost(req);
  let legacy: LegacyMcpStream | undefined;
  if (!streamable && req.query.stream !== undefined) {
    legacy = typeof req.query.stream === 'string' ? legacyMcpStreams.get(req.query.stream) : undefined;
    if (!legacy || legacy.owner !== mcpOwner(req) || legacy.response.writableEnded ||
      (requestedHost && legacy.host && requestedHost !== legacy.host)) return sessionNotFound(res);
  }
  const existingSession = id === undefined ? legacy?.session : mcpSessions.get(id);
  if ((id !== undefined && (!existingSession || (legacy && existingSession !== legacy.session))) ||
    (existingSession && !ownsMcpSession(req, existingSession))) return sessionNotFound(res);

  const messages = Array.isArray(req.body) ? req.body : [req.body];
  const initializing = messages.length > 0 && messages.every(msg => msg?.method === 'initialize');
  if (!existingSession) {
    if (!initializing) return sessionError(res, 400, 'Missing session ID');
    if (legacy?.initializing || !mcpSessions.reserveInitialization()) {
      return sessionError(res, 503, 'MCP session capacity reached');
    }
    if (legacy) legacy.initializing = true;
  } else {
    existingSession.inFlight++;
    existingSession.activity = performance.now();
    res.setHeader('Mcp-Session-Id', existingSession.id);
  }

  const clientName = typeof messages[0]?.params?.clientInfo?.name === 'string'
    ? messages[0].params.clientInfo.name.trim()
    : existingSession?.clientName;
  const requestedBot = (typeof req.query?.bot === 'string' ? req.query.bot.trim() : '') || req.get('x-toolbox-bot')?.trim() || undefined;
  const bot = existingSession?.bot || requestedBot;
  const headerTransport = req.get('x-toolbox-transport')?.trim().toLowerCase();
  const transport: 'stdio' | 'http' | 'sse' =
    existingSession?.transport ||
    (headerTransport === 'stdio' ? 'stdio' : streamable ? 'http' : 'sse');
  const correlationId = req.get('x-correlation-id')?.trim() || undefined;
  const host = existingSession?.host || legacy?.host || requestedHost ||
    (clientName && normalizeMcpHostName(clientName)) || 'Codex CLI';
  const cleanups: Array<() => void> = [];
  const cleanup = () => { for (const close of cleanups.splice(0)) close(); };
  res.once('close', cleanup);
  let streaming = false;
  try {
    const result = await handleMcpMessage(req.body, {
      hostName: host,
      clientName,
      bot,
      transport,
      correlationId,
      sessionId: existingSession?.id,
      sessionSignal: existingSession?.lifetime.signal,
      onResponseWritten: close => cleanups.push(close),
      startProgress: () => {
        if (!existingSession || existingSession.lifetime.signal.aborted) return () => false;
        if (!streamable) return notification => mcpSessions.send(existingSession, notification);
        if (!streaming && !res.destroyed) {
          streaming = true;
          openMcpEventResponse(res);
        }
        return notification => !existingSession.lifetime.signal.aborted && writeMcpEvent(res, notification);
      },
    });
    if (res.destroyed) return;
    if (!existingSession && (Array.isArray(result) ? result : [result]).some(reply => reply?.result?.serverInfo)) {
      if (legacy && (legacy.response.destroyed || legacy.response.writableEnded)) return sessionNotFound(res);
      const session = mcpSessions.issue(host, mcpOwner(req), { clientName, bot, transport });
      if (legacy) {
        clearTimeout(legacy.handshakeTimeout);
        legacy.bind(session);
      }
      res.setHeader('Mcp-Session-Id', session.id);
    }
    if (streaming) {
      if (result !== null && !existingSession?.lifetime.signal.aborted) writeMcpEvent(res, result);
      res.end();
    } else if (legacy) {
      if (result !== null && !existingSession?.lifetime.signal.aborted) writeMcpEvent(legacy.response, result);
      res.status(202).end();
    } else if (result === null) res.status(202).end();
    else res.json(result);
  } finally {
    cleanup();
    if (!existingSession) {
      mcpSessions.releaseInitialization();
      if (legacy) legacy.initializing = false;
    } else {
      existingSession.inFlight--;
      existingSession.activity = performance.now();
    }
  }
}

app.post('/api/mcp', (req, res, next) => postMcp(req, res, true).catch(next));
app.post(['/api/mcp/messages', '/api/mcp/sse'], (req, res, next) => postMcp(req, res, false).catch(next));

app.delete('/api/mcp', (req, res) => {
  const session = mcpSessions.get(req.get('mcp-session-id') ?? '');
  if (!session || !ownsMcpSession(req, session)) return sessionNotFound(res);
  mcpSessions.end(session);
  res.status(204).end();
});

/* ---------- Engineering Docs & Prototype Routes ---------- */
app.get('/api/docs', (_req, res) => {
  res.json({ docs: listWorkspaceDocs(DOCS_DIR) });
});

app.get('/api/docs/:slug', (req, res) => {
  const slug = String(req.params.slug || '');
  const result = findWorkspaceDoc(DOCS_DIR, slug);
  if (!result) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }
  res.json(result);
});

app.get('/raw/:slug', (req, res) => {
  const slug = String(req.params.slug || '');
  const result = findWorkspaceDoc(DOCS_DIR, slug);
  if (!result) {
    res.status(404).type('text/plain; charset=utf-8').send('Document not found');
    return;
  }
  res.type('text/markdown; charset=utf-8').send(result.content);
});

if (fs.existsSync(PROTOTYPE_DIR)) {
  app.use(['/prototype', '/protype'], express.static(PROTOTYPE_DIR));
}

async function startServer() {
  if (ALLOW_UNAUTHENTICATED && !isLoopback(BIND_ADDRESS)) {
    throw new Error('Unauthenticated MCP requires a loopback bind address');
  }
  await gatewayStore.refreshMcpTools(undefined, { force: true });
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(DIST_DIR));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(DIST_DIR, 'index.html'));
    });
  }

  let currentServer: net.Server | undefined;
  let shuttingDown = false;
  let writtenLockPath: string | undefined;
  const dropDaemonLock = () => {
    removeDaemonLockIfOwner(process.pid);
    if (writtenLockPath) {
      try { fs.unlinkSync(writtenLockPath); } catch { /* already removed */ }
    }
  };
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    dropDaemonLock();
    void Promise.all([
      downstreamPool.disconnectAll(),
      gatewayStore.closeMcpConnections(),
    ]).finally(() => {
      dropDaemonLock();
      if (!currentServer) {
        process.exit(0);
        return;
      }
      try { (currentServer as import('http').Server).closeAllConnections?.(); } catch { /* Node <18.2 has no closeAllConnections */ }
      currentServer.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 500).unref();
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Windows has no SIGTERM for child processes. The desktop shell keeps our
  // stdin piped and closes it on exit (or when it dies), so EOF means "shut down".
  if (process.env.TOOLBOX_DESKTOP === '1' && process.env.TOOLBOX_SHUTDOWN_ON_STDIN_EOF === '1') {
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.on('error', shutdown);
    process.stdin.resume();
  }
  process.once('exit', dropDaemonLock);
  process.once('beforeExit', dropDaemonLock);

  const startListening = (port: number, attempt = 0) => {
    const server = app.listen(port, BIND_ADDRESS, () => {
      currentServer = server;
      PORT = (server.address() as net.AddressInfo).port;
      process.env.PORT = String(PORT);
      consoleCookieName = `agent_toolbox_console_${PORT}`;
      writeDaemonLock({
        pid: process.pid,
        port: PORT,
        startedAt: new Date().toISOString(),
        workspaceRoot: ROOT_DIR,
      });
      writtenLockPath = getDaemonLockPath();
      console.log(`Agent-Toolbox gateway & console listening on http://${BIND_ADDRESS}:${PORT}`);
    });
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') {
        if (attempt < 15) {
          setTimeout(() => startListening(port, attempt + 1), 50);
          return;
        }
        const probe = net.createServer();
        probe.once('error', (probeError) => {
          fs.writeSync(2, `Failed to allocate a free loopback port: ${String(probeError)}\n`);
          process.exit(1);
        });
        probe.listen(0, BIND_ADDRESS, () => {
          const freePort = (probe.address() as net.AddressInfo).port;
          probe.close(() => startListening(freePort));
        });
        return;
      }
      fs.writeSync(2, `Failed to listen on ${BIND_ADDRESS}:${port}: ${String(error)}\n`);
      process.exit(1);
    });
  };
  startListening(PORT);
}

startServer().catch((err) => {
  fs.writeSync(2, `Failed to start server: ${String(err)}\n`);
  process.exit(1);
});
