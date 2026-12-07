import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import {
  classifySkillFile,
  normalizeSkillFilePath,
  parseSkillFrontmatter,
} from './gatewayStore';
import { guardedFetch, validateOutboundUrl } from './outboundUrlGuard';
import type {
  DualLayerSkill,
  RemoteSkillCandidate,
  RemoteSkillScanResult,
  SkillFileCategory,
  SkillHostOrigin,
  SkillHostSource,
  SkillRemoteSource,
  WorkspaceSkillCandidate,
} from '../types/toolbox';

export const IGNORED_SKILL_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'system_skills']);
export const MAX_SKILL_BUNDLE_FILE_BYTES = 200 * 1024;
export const MAX_SKILL_BUNDLE_FILES = 60;

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svgz', '.ico', '.bmp', '.tiff',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.pyc', '.class',
  '.mp3', '.mp4', '.wav', '.avi', '.mov', '.webm', '.sqlite', '.db',
]);

export interface HostSkillRootConfig {
  origin: SkillHostOrigin;
  originLabel: string;
  displayPrefix: string;
  rootDir: string;
}

export function slugifySkillId(raw: string, fallback = 'custom-skill'): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || fallback
  );
}

export function getHostSkillRoots(workspaceRoot: string): HostSkillRootConfig[] {
  const home = os.homedir();
  const claudeHome = process.env.CLAUDE_HOME
    ? path.resolve(process.env.CLAUDE_HOME)
    : path.join(home, '.claude');
  const codexHome = process.env.CODEX_HOME
    ? path.resolve(process.env.CODEX_HOME)
    : path.join(home, '.codex');
  const agentsHome = process.env.AGENTS_HOME
    ? path.resolve(process.env.AGENTS_HOME)
    : path.join(home, '.agents');

  return [
    {
      origin: 'workspace-skills',
      originLabel: '工作区 skills/',
      displayPrefix: 'skills/',
      rootDir: path.resolve(workspaceRoot, 'skills'),
    },
    {
      origin: 'workspace-claude',
      originLabel: '工作区 .claude/skills/',
      displayPrefix: '.claude/skills/',
      rootDir: path.resolve(workspaceRoot, '.claude', 'skills'),
    },
    {
      origin: 'workspace-agents',
      originLabel: '工作区 .agents/skills/',
      displayPrefix: '.agents/skills/',
      rootDir: path.resolve(workspaceRoot, '.agents', 'skills'),
    },
    {
      origin: 'user-claude',
      originLabel: 'Claude 全局 ~/.claude/skills/',
      displayPrefix: '~/.claude/skills/',
      rootDir: path.join(claudeHome, 'skills'),
    },
    {
      origin: 'user-codex',
      originLabel: 'Codex 全局 ~/.codex/skills/',
      displayPrefix: '~/.codex/skills/',
      rootDir: path.join(codexHome, 'skills'),
    },
    {
      origin: 'user-agents',
      originLabel: '通用全局 ~/.agents/skills/',
      displayPrefix: '~/.agents/skills/',
      rootDir: path.join(agentsHome, 'skills'),
    },
  ];
}

function hasSkillEntryFile(dirPath: string): boolean {
  if (fs.existsSync(path.join(dirPath, 'SKILL.md'))) return true;
  try {
    return fs.readdirSync(dirPath).some((name) => name.toLowerCase() === 'skill.md');
  } catch {
    return false;
  }
}

export function readSkillDirectoryFromRoot(
  rootDir: string,
  relativeDir: string,
  displayPrefix = 'skills/'
): {
  relativeDir?: string;
  files?: Array<{ path: string; content: string; sizeBytes: number }>;
  error?: string;
} {
  const cleanRel = normalizeSkillFilePath(relativeDir);
  if (!cleanRel) {
    return { error: `目录路径非法，仅允许 ${displayPrefix} 下的相对路径。` };
  }
  const segs = cleanRel.split('/');
  if (segs.some((s) => s.startsWith('.') || IGNORED_SKILL_DIRS.has(s))) {
    return { error: '禁止导入受保护或隐藏目录。' };
  }
  if (!fs.existsSync(rootDir)) {
    return { error: `不存在目录 ${displayPrefix}。` };
  }

  const realRoot = fs.realpathSync(rootDir);
  const candidateAbs = path.resolve(rootDir, cleanRel);
  if (!candidateAbs.startsWith(rootDir + path.sep) || !fs.existsSync(candidateAbs)) {
    return { error: `未找到目录 ${displayPrefix}${cleanRel}。` };
  }

  const realTargetDir = fs.realpathSync(candidateAbs);
  if (!realTargetDir.startsWith(realRoot + path.sep) || !fs.statSync(realTargetDir).isDirectory()) {
    return { error: '目标目录超出允许的目录范围。' };
  }

  const collected: Array<{ path: string; content: string; sizeBytes: number }> = [];

  const walk = (currentDir: string, relPrefix: string, depth: number) => {
    if (depth > 4 || collected.length >= MAX_SKILL_BUNDLE_FILES) return;
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (collected.length >= MAX_SKILL_BUNDLE_FILES) break;
      if (entry.name.startsWith('.') || IGNORED_SKILL_DIRS.has(entry.name)) continue;

      const absChild = path.join(currentDir, entry.name);
      let realChild: string;
      try {
        realChild = fs.realpathSync(absChild);
      } catch {
        continue;
      }
      if (!realChild.startsWith(realTargetDir + path.sep)) continue;

      const relChild = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const stat = fs.statSync(realChild);
      if (stat.isDirectory()) {
        walk(realChild, relChild, depth + 1);
      } else if (stat.isFile()) {
        if (stat.size > MAX_SKILL_BUNDLE_FILE_BYTES) continue;
        const buf = fs.readFileSync(realChild);
        if (buf.includes(0)) continue;
        const normalizedRel = normalizeSkillFilePath(relChild);
        if (!normalizedRel) continue;
        collected.push({
          path: normalizedRel,
          content: buf.toString('utf8'),
          sizeBytes: stat.size,
        });
      }
    }
  };

  walk(realTargetDir, '', 0);
  if (!collected.some((f) => f.path === 'SKILL.md')) {
    return { error: `目录 ${displayPrefix}${cleanRel} 缺少必需的 SKILL.md 入口文件。` };
  }

  return { relativeDir: cleanRel, files: collected };
}

function scanCandidatesInRoot(
  root: HostSkillRootConfig,
  existingById: Map<string, DualLayerSkill>
): WorkspaceSkillCandidate[] {
  if (!fs.existsSync(root.rootDir)) return [];
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root.rootDir);
  } catch {
    return [];
  }
  const candidateRelDirs: string[] = [];

  const scan = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 2) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.') || IGNORED_SKILL_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      let realAbs: string;
      try {
        realAbs = fs.realpathSync(abs);
        if (!fs.statSync(realAbs).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!realAbs.startsWith(realRoot + path.sep)) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (hasSkillEntryFile(realAbs)) {
        candidateRelDirs.push(rel);
      } else {
        scan(realAbs, rel, depth + 1);
      }
    }
  };

  scan(realRoot, '', 0);

  const candidates: WorkspaceSkillCandidate[] = [];
  for (const relDir of candidateRelDirs.sort()) {
    const read = readSkillDirectoryFromRoot(root.rootDir, relDir, root.displayPrefix);
    if (!read.files) continue;
    const entryFile = read.files.find((f) => f.path === 'SKILL.md');
    const fm = entryFile ? parseSkillFrontmatter(entryFile.content) : {};
    const id = slugifySkillId(fm.name || relDir.split('/').pop() || relDir);
    const existing = existingById.get(id);
    const filesMeta = read.files.map((f) => ({
      path: f.path,
      category: classifySkillFile(f.path).category,
      sizeBytes: f.sizeBytes,
    }));
    const scriptPaths = filesMeta.filter((f) => f.category === 'script').map((f) => f.path);
    candidates.push({
      relativeDir: relDir,
      id,
      version: fm.version || '1.0.0',
      summary: (fm.description || `${root.originLabel}${relDir}`).slice(0, 180),
      fileCount: read.files.length,
      files: filesMeta,
      alreadyImported: Boolean(existing),
      origin: root.origin,
      originLabel: root.originLabel,
      displayPath: `${root.displayPrefix}${relDir}`,
      hasScripts: scriptPaths.length > 0,
      scriptPaths,
      existingVersion: existing?.version,
      existingSourceType: existing?.sourceType,
    });
  }
  return candidates;
}

export function listWorkspaceSkillCandidates(
  workspaceRoot: string,
  existingSkills: DualLayerSkill[]
): WorkspaceSkillCandidate[] {
  const roots = getHostSkillRoots(workspaceRoot);
  const wsRoot = roots.find((r) => r.origin === 'workspace-skills')!;
  const existingById = new Map(existingSkills.map((s) => [s.id, s]));
  return scanCandidatesInRoot(wsRoot, existingById);
}

export function listLocalSkillCandidates(
  workspaceRoot: string,
  existingSkills: DualLayerSkill[],
  origins?: SkillHostOrigin[]
): WorkspaceSkillCandidate[] {
  const existingById = new Map(existingSkills.map((s) => [s.id, s]));
  const roots = getHostSkillRoots(workspaceRoot);
  const allowed = origins?.length ? new Set(origins) : null;
  const results: WorkspaceSkillCandidate[] = [];
  for (const root of roots) {
    if (allowed && !allowed.has(root.origin)) continue;
    results.push(...scanCandidatesInRoot(root, existingById));
  }
  return results;
}

export function readLocalSkillBundle(
  workspaceRoot: string,
  origin: SkillHostOrigin,
  relativeDir: string
): {
  id?: string;
  version?: string;
  summary?: string;
  skillMarkdown?: string;
  files?: Array<{ path: string; content: string; sizeBytes: number }>;
  hostSource?: SkillHostSource;
  displayPath?: string;
  error?: string;
} {
  const root = getHostSkillRoots(workspaceRoot).find((r) => r.origin === origin);
  if (!root) {
    return { error: `不支持的本机来源类型：${origin}` };
  }
  const read = readSkillDirectoryFromRoot(root.rootDir, relativeDir, root.displayPrefix);
  if (read.error || !read.files || !read.relativeDir) {
    return { error: read.error || '无法读取本机 Skill 目录。' };
  }
  const entryFile = read.files.find((f) => f.path === 'SKILL.md');
  const fm = entryFile ? parseSkillFrontmatter(entryFile.content) : {};
  const id = slugifySkillId(fm.name || read.relativeDir.split('/').pop() || read.relativeDir);
  const displayPath = `${root.displayPrefix}${read.relativeDir}`;
  return {
    id,
    version: fm.version,
    summary: fm.description,
    skillMarkdown: entryFile?.content,
    files: read.files,
    displayPath,
    hostSource: {
      origin: root.origin,
      originLabel: root.originLabel,
      relativeDir: read.relativeDir,
      displayPath,
    },
  };
}

export interface ParsedGitHubUrl {
  owner: string;
  repo: string;
  ref?: string;
  subdir: string;
  blobPath?: string;
  repoUrl: string;
}

export function parseGitHubRepoUrl(rawUrl: string): ParsedGitHubUrl | null {
  let suppliedUrl = rawUrl.trim();
  try {
    const u = new URL(suppliedUrl);
    if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'github.com') {
      suppliedUrl = `https://github.com${u.pathname}`;
    }
  } catch {
    // Let regex below reject invalid URLs
  }
  const blobMatch = suppliedUrl.match(
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/blob\/([^/]+)\/(.+)$/i
  );
  if (blobMatch) {
    const [, owner, rawRepo, ref, rawFilePath] = blobMatch;
    const repo = rawRepo.replace(/\.git$/i, '');
    const filePath = rawFilePath.replace(/^\/+|\/+$/g, '');
    const isSkillMd = path.posix.basename(filePath).toLowerCase() === 'skill.md';
    const dir = path.posix.dirname(filePath);
    return {
      owner,
      repo,
      ref,
      subdir: isSkillMd ? (dir === '.' ? '' : dir) : '',
      blobPath: filePath,
      repoUrl: `https://github.com/${owner}/${repo}`,
    };
  }

  const treeSubdirMatch = suppliedUrl.match(
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/tree\/([^/]+)\/(.+?)\/?$/i
  );
  if (treeSubdirMatch) {
    const [, owner, rawRepo, ref, rawSubdir] = treeSubdirMatch;
    const repo = rawRepo.replace(/\.git$/i, '');
    const subdir = rawSubdir.replace(/^\/+|\/+$/g, '');
    return {
      owner,
      repo,
      ref,
      subdir,
      repoUrl: `https://github.com/${owner}/${repo}`,
    };
  }

  const repoMatch = suppliedUrl.match(
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/tree\/([^/]+)\/?)?\/?$/i
  );
  if (repoMatch) {
    const [, owner, rawRepo, ref] = repoMatch;
    const repo = rawRepo.replace(/\.git$/i, '');
    return {
      owner,
      repo,
      ref: ref || undefined,
      subdir: '',
      repoUrl: `https://github.com/${owner}/${repo}`,
    };
  }

  return null;
}

const STRICT_GITHUB_PROXY_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
]);

function shouldBypassProxy(hostname: string): boolean {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (!noProxy) return false;
  const lower = hostname.toLowerCase();
  return noProxy.split(',').some((raw) => {
    const rule = raw.trim().toLowerCase();
    if (!rule) return false;
    if (rule === '*') return true;
    const clean = rule.startsWith('.') ? rule.slice(1) : rule;
    return lower === clean || lower.endsWith(`.${clean}`);
  });
}

function configuredHttpsProxy(): URL | null {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function fetchViaHttpsProxyOnce(
  target: URL,
  proxyUrl: URL,
  headers: Headers
): Promise<Response> {
  const port = Number(target.port) || 443;
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
  const proxyAuth =
    proxyUrl.username || proxyUrl.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`
      : undefined;

  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    let rawSocket: import('node:net').Socket | undefined;
    let tlsSocket: tls.TLSSocket | undefined;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      tlsSocket?.destroy();
      rawSocket?.destroy();
      reject(err);
    };

    const connectReq = (proxyUrl.protocol === 'https:' ? https : http).request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${port}`,
      headers: {
        host: `${target.hostname}:${port}`,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      },
      timeout: 15_000,
    });

    connectReq.on('timeout', () => {
      connectReq.destroy();
      fail(new Error(`GitHub proxy CONNECT timed out for ${target.hostname}`));
    });
    connectReq.on('error', (err) => fail(err));

    connectReq.on('connect', (connectRes, socket) => {
      rawSocket = socket;
      if (connectRes.statusCode !== 200) {
        fail(new Error(`GitHub proxy CONNECT failed (${connectRes.statusCode})`));
        return;
      }
      tlsSocket = tls.connect({ socket, servername: target.hostname });
      tlsSocket.on('error', (err) => fail(err));

      const req = https.request(
        target,
        {
          method: 'GET',
          agent: false,
          createConnection: () => tlsSocket!,
          headers: Object.fromEntries(headers),
          timeout: 30_000,
        },
        (incoming) => {
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(incoming.headers)) {
            if (v !== undefined) responseHeaders.set(k, Array.isArray(v) ? v.join(', ') : v);
          }
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          incoming.on('error', (err) => fail(err));
          incoming.on('end', () => {
            if (settled) return;
            settled = true;
            const status = incoming.statusCode || 200;
            resolve(
              new Response(
                [204, 205, 304].includes(status) ? null : Buffer.concat(chunks),
                { status, headers: responseHeaders }
              )
            );
          });
        }
      );
      req.on('timeout', () => {
        req.destroy();
        fail(new Error(`GitHub request timed out for ${target.hostname}`));
      });
      req.on('error', (err) => fail(err));
      req.end();
    });

    connectReq.end();
  });
}

async function fetchGitHubOutbound(
  url: string,
  headersObj: Record<string, string>,
  allowPrivateNetwork: boolean
): Promise<Response> {
  const initialUrl = new URL(url);
  const proxyUrl = configuredHttpsProxy();
  const canUseProxy =
    Boolean(proxyUrl) &&
    initialUrl.protocol === 'https:' &&
    STRICT_GITHUB_PROXY_HOSTS.has(initialUrl.hostname.toLowerCase()) &&
    !shouldBypassProxy(initialUrl.hostname);

  if (!canUseProxy || !proxyUrl) {
    return guardedFetch(url, { headers: headersObj }, { allowPrivateNetwork });
  }

  let target = initialUrl;
  const headers = new Headers(headersObj);
  for (let hop = 0; hop <= 10; hop++) {
    if (
      target.protocol !== 'https:' ||
      !STRICT_GITHUB_PROXY_HOSTS.has(target.hostname.toLowerCase())
    ) {
      throw new Error('GitHub redirect target rejected by strict host allowlist.');
    }
    await validateOutboundUrl(target.href, { allowPrivateNetwork: false });
    const response = await fetchViaHttpsProxyOnce(target, proxyUrl, headers);
    if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.has('location')) {
      return response;
    }
    await response.body?.cancel();
    const next = new URL(response.headers.get('location')!, target);
    if (next.origin !== target.origin) {
      headers.delete('authorization');
      headers.delete('cookie');
    }
    target = next;
  }
  throw new Error('Outbound URL rejected: too many redirects.');
}

function githubApiBase(): string {
  return (process.env.TOOLBOX_GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
}

function buildGitHubHeaders(apiBase: string, githubToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'Agent-Toolbox',
  };
  const configuredCustomApi = process.env.TOOLBOX_GITHUB_API_URL?.replace(/\/$/, '');
  const isTrustedApi =
    apiBase === 'https://api.github.com' ||
    (Boolean(configuredCustomApi) && apiBase === configuredCustomApi);
  if (githubToken && isTrustedApi) {
    headers.authorization = `Bearer ${githubToken}`;
  }
  return headers;
}

async function resolveGitHubDefaultBranch(
  apiBase: string,
  owner: string,
  repo: string,
  allowPrivateNetwork: boolean,
  headers: Record<string, string>
): Promise<string> {
  const repoUrl = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const res = await fetchGitHubOutbound(repoUrl, headers, allowPrivateNetwork);
  if (res.ok) {
    try {
      const data = (await res.json()) as { default_branch?: string };
      if (typeof data.default_branch === 'string' && data.default_branch.trim()) {
        return data.default_branch.trim();
      }
    } catch {
      // fallback below
    }
  }
  return 'main';
}

export async function fetchGitHubFileContent(
  apiBase: string,
  owner: string,
  repo: string,
  filePath: string,
  ref: string | undefined,
  allowPrivateNetwork: boolean,
  githubToken?: string,
  blobSha?: string
): Promise<string | null> {
  const headers = buildGitHubHeaders(apiBase, githubToken);
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  const refSuffix = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const fileUrl = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}${refSuffix}`;
  const response = await fetchGitHubOutbound(fileUrl, headers, allowPrivateNetwork);
  if (response.ok) {
    const body = (await response.json()) as { content?: string; encoding?: string };
    if (body.encoding === 'base64' && body.content) {
      return Buffer.from(body.content.replace(/\n/g, ''), 'base64').toString('utf8');
    }
  }
  if (blobSha) {
    const blobUrl = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(blobSha)}`;
    const blobRes = await fetchGitHubOutbound(blobUrl, headers, allowPrivateNetwork);
    if (blobRes.ok) {
      const body = (await blobRes.json()) as { content?: string; encoding?: string };
      if (body.encoding === 'base64' && body.content) {
        return Buffer.from(body.content.replace(/\n/g, ''), 'base64').toString('utf8');
      }
    }
  }
  return null;
}

interface GitHubTreeItem {
  path: string;
  type: string;
  sha?: string;
  size?: number;
}

interface DiscoveredRemoteSkillDir {
  subdir: string;
  skillMdPath: string;
  skillMdSha?: string;
  entries: Array<{
    relPath: string;
    repoPath: string;
    sha?: string;
    sizeBytes: number;
    category: SkillFileCategory;
  }>;
}

function isIgnoredRepoPath(relSegments: string[]): boolean {
  if (relSegments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.') || IGNORED_SKILL_DIRS.has(seg))) {
    return true;
  }
  const last = relSegments[relSegments.length - 1] || '';
  const ext = path.posix.extname(last).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

interface ZipCentralEntry {
  repoPath: string;
  rawFilename: string;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

const crc32Table = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (crc >>> 8) ^ crc32Table[(crc ^ byte) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function parseGitHubArchiveIndex(archive: Buffer): {
  entries: Map<string, ZipCentralEntry>;
  topFolder?: string;
} {
  const minEocd = Math.max(0, archive.length - 65_557);
  let eocd = -1;
  for (let offset = archive.length - 22; offset >= minEocd; offset--) {
    if (
      archive.readUInt32LE(offset) === 0x06054b50 &&
      offset + 22 + archive.readUInt16LE(offset + 20) === archive.length
    ) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('GitHub 归档不是有效的 ZIP 文件。');
  const count = archive.readUInt16LE(eocd + 10);
  const directorySize = archive.readUInt32LE(eocd + 12);
  let cursor = archive.readUInt32LE(eocd + 16);
  if (count === 0xffff || directorySize === 0xffffffff || cursor === 0xffffffff || cursor + directorySize > eocd) {
    throw new Error('暂不支持 ZIP64 格式的超大仓库归档。');
  }
  if (count > 25_000) throw new Error('仓库归档包含过多文件。');

  const entries = new Map<string, ZipCentralEntry>();
  let topFolder: string | undefined;

  for (let index = 0; index < count; index++) {
    if (cursor + 46 > archive.length || archive.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('GitHub 归档 ZIP 目录结构无效。');
    }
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
    const rawFilename = archive.subarray(cursor + 46, cursor + 46 + filenameLength).toString('utf8');
    cursor += 46 + filenameLength + extraLength + commentLength;

    if (flags & 1) continue;
    const unixMode = externalAttributes >>> 16;
    const fileType = unixMode & 0xf000;
    if (fileType === 0xa000 || (fileType && fileType !== 0x8000 && fileType !== 0x4000)) continue;

    const normalized = rawFilename.replace(/\\/g, '/');
    if (normalized.endsWith('/')) continue;
    if (!normalized || normalized.includes('\0') || normalized.startsWith('/') || /^[a-z]:/i.test(normalized)) continue;
    const slashIdx = normalized.indexOf('/');
    if (slashIdx <= 0) continue;
    if (!topFolder) topFolder = normalized.slice(0, slashIdx);
    const repoPath = normalized.slice(slashIdx + 1);
    if (!repoPath || repoPath.split('/').some((part) => part === '..' || part === '.')) continue;
    if (uncompressedSize > MAX_SKILL_BUNDLE_FILE_BYTES) continue;
    if (entries.has(repoPath)) continue;

    entries.set(repoPath, {
      repoPath,
      rawFilename,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localOffset,
    });
  }

  return { entries, topFolder };
}

function extractZipEntryText(archive: Buffer, entry: ZipCentralEntry): string | null {
  const { localOffset, rawFilename, compressedSize, uncompressedSize, method, crc } = entry;
  if (uncompressedSize > MAX_SKILL_BUNDLE_FILE_BYTES) return null;
  if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== 0x04034b50) return null;
  const localNameLength = archive.readUInt16LE(localOffset + 26);
  const localExtraLength = archive.readUInt16LE(localOffset + 28);
  if (archive.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8') !== rawFilename) {
    return null;
  }
  const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
  if (dataOffset + compressedSize > archive.length) return null;
  const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);

  let contents: Buffer;
  if (method === 0) {
    contents = Buffer.from(compressed);
  } else if (method === 8) {
    contents = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_SKILL_BUNDLE_FILE_BYTES });
  } else {
    return null;
  }
  if (contents.length !== uncompressedSize || crc32(contents) !== crc) return null;
  if (contents.includes(0)) return null;
  return contents.toString('utf8');
}

function discoverSkillsFromBlobs(
  allBlobs: GitHubTreeItem[],
  scopeSubdir: string
): DiscoveredRemoteSkillDir[] {
  const scopePrefix = scopeSubdir ? `${scopeSubdir}/` : '';
  const scopedBlobs = allBlobs.filter((item) =>
    scopeSubdir ? item.path.startsWith(scopePrefix) : true
  );

  const skillEntryBlobs = scopedBlobs.filter(
    (item) => path.posix.basename(item.path).toLowerCase() === 'skill.md'
  );

  const seenDirs = new Set<string>();
  const discovered: DiscoveredRemoteSkillDir[] = [];

  for (const entryBlob of skillEntryBlobs) {
    const dir = path.posix.dirname(entryBlob.path);
    const subdir = dir === '.' ? '' : dir;
    if (seenDirs.has(subdir)) continue;

    const dirSegs = subdir ? subdir.split('/') : [];
    const relativeToScopeSegs = scopeSubdir
      ? dirSegs.slice(scopeSubdir.split('/').length)
      : dirSegs;
    if (relativeToScopeSegs.some((seg) => IGNORED_SKILL_DIRS.has(seg))) {
      continue;
    }

    seenDirs.add(subdir);

    const dirPrefix = subdir ? `${subdir}/` : '';
    const entries: DiscoveredRemoteSkillDir['entries'] = [];
    for (const blob of scopedBlobs) {
      if (entries.length >= MAX_SKILL_BUNDLE_FILES) break;
      if (dirPrefix && !blob.path.startsWith(dirPrefix)) continue;
      const relRaw = dirPrefix ? blob.path.slice(dirPrefix.length) : blob.path;
      const normalizedRel = normalizeSkillFilePath(relRaw);
      if (!normalizedRel) continue;
      const segs = normalizedRel.split('/');
      if (isIgnoredRepoPath(segs)) continue;
      const sizeBytes = typeof blob.size === 'number' ? blob.size : 0;
      if (sizeBytes > MAX_SKILL_BUNDLE_FILE_BYTES) continue;

      entries.push({
        relPath: normalizedRel,
        repoPath: blob.path,
        sha: blob.sha,
        sizeBytes,
        category: classifySkillFile(normalizedRel).category,
      });
    }

    if (!entries.some((e) => e.relPath === 'SKILL.md')) continue;
    discovered.push({
      subdir,
      skillMdPath: entryBlob.path,
      skillMdSha: entryBlob.sha,
      entries,
    });
  }

  const subdirSet = new Set(discovered.map((d) => d.subdir).filter(Boolean));
  for (const item of discovered) {
    const basePrefix = item.subdir ? `${item.subdir}/` : '';
    item.entries = item.entries.filter((e) => {
      if (e.relPath === 'SKILL.md') return true;
      const fullParent = basePrefix + path.posix.dirname(e.relPath);
      for (const otherDir of subdirSet) {
        if (otherDir === item.subdir) continue;
        if (fullParent === otherDir || fullParent.startsWith(`${otherDir}/`)) {
          return false;
        }
      }
      return true;
    });
  }

  discovered.sort((a, b) => a.subdir.localeCompare(b.subdir));
  return discovered;
}

interface ArchiveCacheEntry {
  archive: Buffer;
  index: Map<string, ZipCentralEntry>;
  commitSha?: string;
  cachedAt: number;
}

const ARCHIVE_CACHE_TTL_MS = 60_000;
const archiveCache = new Map<string, ArchiveCacheEntry>();

interface ResolvedGitHubSourceContext {
  ref: string;
  commitSha?: string;
  discovered: DiscoveredRemoteSkillDir[];
  readFileText: (repoPath: string, blobSha?: string) => Promise<string | null>;
}

async function loadGitHubArchiveContext(
  parsed: ParsedGitHubUrl,
  allowPrivateNetwork: boolean
): Promise<ResolvedGitHubSourceContext> {
  const ref = parsed.ref || 'HEAD';
  const cacheKey = `${parsed.owner}/${parsed.repo}@${ref}`;
  const archiveBase = (process.env.TOOLBOX_GITHUB_ARCHIVE_URL || 'https://github.com').replace(/\/$/, '');
  const allowGithubPrivate = allowPrivateNetwork || process.env.TOOLBOX_GITHUB_ALLOW_PRIVATE === 'true';

  let cached = archiveCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt > ARCHIVE_CACHE_TTL_MS) {
    archiveCache.delete(cacheKey);
    cached = undefined;
  }

  if (!cached) {
    const refSegment = ref === 'HEAD' ? 'HEAD' : encodeURIComponent(ref);
    const archiveUrl = `${archiveBase}/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/archive/${refSegment}.zip`;
    await validateOutboundUrl(archiveUrl, { allowPrivateNetwork: allowGithubPrivate });
    const response = await fetchGitHubOutbound(
      archiveUrl,
      { 'user-agent': 'Agent-Toolbox' },
      allowGithubPrivate
    );
    if (!response.ok) {
      if (response.status === 404 || response.status === 401 || response.status === 403) {
        throw new Error(
          `无法直接拉取仓库归档（HTTP ${response.status}）。若为私有仓库，请在 Vault 中配置 GITHUB_PERSONAL_TOKEN；若为公开仓库请检查仓库地址或分支名。`
        );
      }
      throw new Error(`GitHub 仓库归档下载失败（${response.status}）。`);
    }
    const archive = Buffer.from(await response.arrayBuffer());
    if (archive.length > 100 * 1024 * 1024) {
      throw new Error('GitHub 仓库归档体积超过 100MB 安全上限。');
    }
    const parsedZip = parseGitHubArchiveIndex(archive);
    const cdHeader = response.headers.get('content-disposition') || '';
    const shaMatch = cdHeader.match(/-([0-9a-f]{40})\.zip/i) || parsedZip.topFolder?.match(/-([0-9a-f]{40})$/i);
    cached = {
      archive,
      index: parsedZip.entries,
      commitSha: shaMatch ? shaMatch[1] : undefined,
      cachedAt: Date.now(),
    };
    if (archiveCache.size >= 4) {
      const oldestKey = archiveCache.keys().next().value;
      if (oldestKey) archiveCache.delete(oldestKey);
    }
    archiveCache.set(cacheKey, cached);
  }

  const allBlobs: GitHubTreeItem[] = Array.from(cached.index.values()).map((e) => ({
    path: e.repoPath,
    type: 'blob',
    size: e.uncompressedSize,
  }));
  const discovered = discoverSkillsFromBlobs(allBlobs, parsed.subdir);
  const entryRef = cached;

  return {
    ref,
    commitSha: entryRef.commitSha,
    discovered,
    readFileText: async (repoPath: string) => {
      const entry = entryRef.index.get(repoPath);
      if (!entry) return null;
      return extractZipEntryText(entryRef.archive, entry);
    },
  };
}

async function loadGitHubTreeContext(
  parsed: ParsedGitHubUrl,
  allowPrivateNetwork: boolean,
  githubToken?: string
): Promise<ResolvedGitHubSourceContext> {
  const apiBase = githubApiBase();
  const allowGithubPrivate = allowPrivateNetwork || process.env.TOOLBOX_GITHUB_ALLOW_PRIVATE === 'true';
  await validateOutboundUrl(apiBase, { allowPrivateNetwork: allowGithubPrivate });
  const headers = buildGitHubHeaders(apiBase, githubToken);

  const ref =
    parsed.ref ||
    (await resolveGitHubDefaultBranch(apiBase, parsed.owner, parsed.repo, allowGithubPrivate, headers));

  const treeUrl = `${apiBase}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
  const treeRes = await fetchGitHubOutbound(treeUrl, headers, allowGithubPrivate);

  if (!treeRes.ok) {
    if (treeRes.status === 401 || treeRes.status === 403) {
      throw new Error('GitHub 仓库鉴权失败或触发速率限制，请在 Vault 中配置 GITHUB_PERSONAL_TOKEN 后重试。');
    }
    if (treeRes.status === 404) {
      throw new Error(`未找到 GitHub 仓库或分支：${parsed.owner}/${parsed.repo}@${ref}`);
    }
    throw new Error(`GitHub 仓库文件树请求失败（${treeRes.status}）。`);
  }

  const treeBody = (await treeRes.json()) as { sha?: string; tree?: GitHubTreeItem[] };
  const allBlobs = (Array.isArray(treeBody.tree) ? treeBody.tree : []).filter(
    (item) => item && item.type === 'blob' && typeof item.path === 'string'
  );
  const discovered = discoverSkillsFromBlobs(allBlobs, parsed.subdir);

  return {
    ref,
    commitSha: typeof treeBody.sha === 'string' ? treeBody.sha : undefined,
    discovered,
    readFileText: async (repoPath: string, blobSha?: string) =>
      fetchGitHubFileContent(
        apiBase,
        parsed.owner,
        parsed.repo,
        repoPath,
        ref,
        allowGithubPrivate,
        githubToken,
        blobSha
      ),
  };
}

async function resolveGitHubSourceContext(
  parsed: ParsedGitHubUrl,
  allowPrivateNetwork: boolean,
  githubToken?: string
): Promise<ResolvedGitHubSourceContext> {
  const hasCustomApi = Boolean(process.env.TOOLBOX_GITHUB_API_URL);
  // Public GitHub repositories without an explicit token or custom test API fetch the archive ZIP directly
  // so they never hit api.github.com's 60 req/hr unauthenticated rate limit or require a Vault token.
  if (!hasCustomApi && !githubToken) {
    return loadGitHubArchiveContext(parsed, allowPrivateNetwork);
  }
  try {
    return await loadGitHubTreeContext(parsed, allowPrivateNetwork, githubToken);
  } catch (err) {
    if (!hasCustomApi) {
      try {
        return await loadGitHubArchiveContext(parsed, allowPrivateNetwork);
      } catch {
        // Surface the original authenticated API error if archive fallback also cannot access (e.g. private repo)
      }
    }
    throw err;
  }
}

export async function scanGitHubRepoSkills(
  repoUrl: string,
  options: {
    allowPrivateNetwork: boolean;
    githubToken?: string;
    existingSkills: DualLayerSkill[];
  }
): Promise<RemoteSkillScanResult> {
  const parsed = parseGitHubRepoUrl(repoUrl);
  if (!parsed) {
    throw new Error('请输入有效的 GitHub 仓库或目录 URL（如 https://github.com/owner/repo）。');
  }

  const ctx = await resolveGitHubSourceContext(parsed, options.allowPrivateNetwork, options.githubToken);
  if (ctx.discovered.length === 0) {
    throw new Error('仓库中未扫描到任何包含 SKILL.md 的目录。');
  }

  const existingById = new Map(options.existingSkills.map((s) => [s.id, s]));

  const candidates = await mapWithConcurrency(ctx.discovered, 6, async (dir) => {
    const md = await ctx.readFileText(dir.skillMdPath, dir.skillMdSha);
    const fm = md ? parseSkillFrontmatter(md) : {};
    const fallbackName = dir.subdir ? dir.subdir.split('/').pop() || parsed.repo : parsed.repo;
    const id = slugifySkillId(fm.name || fallbackName);
    const existing = existingById.get(id);
    const scriptPaths = dir.entries.filter((e) => e.category === 'script').map((e) => e.relPath);

    return {
      id,
      name: fm.name || id,
      version: fm.version || '1.0.0',
      summary: (fm.description || `来自 ${parsed.owner}/${parsed.repo}${dir.subdir ? ` (${dir.subdir})` : ''}`).slice(0, 180),
      subdir: dir.subdir,
      fileCount: dir.entries.length,
      hasScripts: scriptPaths.length > 0,
      scriptPaths,
      files: dir.entries.map((e) => ({
        path: e.relPath,
        category: e.category,
        sizeBytes: e.sizeBytes,
      })),
      alreadyImported: Boolean(existing),
      existingVersion: existing?.version,
      existingSourceType: existing?.sourceType,
    } satisfies RemoteSkillCandidate;
  });

  return {
    repo: `${parsed.owner}/${parsed.repo}`,
    repoUrl: parsed.repoUrl,
    ref: ctx.ref,
    commitSha: ctx.commitSha,
    candidates,
  };
}

export interface FetchedRemoteSkillBundle {
  id: string;
  name: string;
  version: string;
  summary: string;
  skillMarkdown: string;
  files: Array<{ path: string; content: string; sizeBytes: number }>;
  hasScripts: boolean;
  scriptPaths: string[];
  remoteSource: SkillRemoteSource;
  sourcePath: string;
}

export async function fetchGitHubSkillBundles(
  repoUrl: string,
  subdirs: string[],
  options: {
    ref?: string;
    allowPrivateNetwork: boolean;
    githubToken?: string;
  }
): Promise<{
  repo: string;
  ref: string;
  commitSha?: string;
  bundles: FetchedRemoteSkillBundle[];
}> {
  const parsed = parseGitHubRepoUrl(repoUrl);
  if (!parsed) {
    throw new Error('请输入有效的 GitHub 仓库或目录 URL。');
  }
  const effectiveParsed: ParsedGitHubUrl = {
    ...parsed,
    ref: options.ref || parsed.ref,
    // When importing explicit subdirs from the repo root, keep subdir empty so tree scan sees all subdirs
    subdir: subdirs.length === 1 && parsed.subdir === subdirs[0] ? parsed.subdir : '',
  };

  const ctx = await resolveGitHubSourceContext(
    effectiveParsed,
    options.allowPrivateNetwork,
    options.githubToken
  );

  const wantedSet = new Set(subdirs.map((s) => s.replace(/^\/+|\/+$/g, '')));
  const targets = ctx.discovered.filter((d) => wantedSet.has(d.subdir));
  if (targets.length === 0) {
    throw new Error('未在仓库中找到所选的 Skill 目录。');
  }

  const bundles: FetchedRemoteSkillBundle[] = [];
  for (const dir of targets) {
    const fetchedFiles = await mapWithConcurrency(dir.entries, 6, async (entry) => {
      const content = await ctx.readFileText(entry.repoPath, entry.sha);
      if (content === null || content.includes('\0')) return null;
      if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_BUNDLE_FILE_BYTES) return null;
      return {
        path: entry.relPath,
        content,
        sizeBytes: Buffer.byteLength(content, 'utf8'),
      };
    });

    const files = fetchedFiles.filter((f): f is { path: string; content: string; sizeBytes: number } => Boolean(f));
    const entryFile = files.find((f) => f.path === 'SKILL.md');
    if (!entryFile) {
      throw new Error(`远端目录 ${dir.subdir || '/'} 缺少可读取的 SKILL.md 文件。`);
    }
    const fm = parseSkillFrontmatter(entryFile.content);
    const fallbackName = dir.subdir ? dir.subdir.split('/').pop() || parsed.repo : parsed.repo;
    const id = slugifySkillId(fm.name || fallbackName);
    const scriptPaths = files
      .filter((f) => classifySkillFile(f.path).category === 'script')
      .map((f) => f.path);

    bundles.push({
      id,
      name: fm.name || id,
      version: fm.version || '1.0.0',
      summary: (fm.description || `来自 GitHub ${parsed.owner}/${parsed.repo}${dir.subdir ? `/${dir.subdir}` : ''}`).slice(0, 220),
      skillMarkdown: entryFile.content,
      files,
      hasScripts: scriptPaths.length > 0,
      scriptPaths,
      remoteSource: {
        repo: `${parsed.owner}/${parsed.repo}`,
        repoUrl: parsed.repoUrl,
        ref: ctx.ref,
        commitSha: ctx.commitSha,
        subdir: dir.subdir,
        allowPrivateNetwork: options.allowPrivateNetwork,
      },
      sourcePath: `${parsed.owner}/${parsed.repo}${dir.subdir ? `/${dir.subdir}` : ''}@${ctx.ref}`,
    });
  }

  return {
    repo: `${parsed.owner}/${parsed.repo}`,
    ref: ctx.ref,
    commitSha: ctx.commitSha,
    bundles,
  };
}
