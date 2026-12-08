import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { readSkillDirectoryFromRoot } from '../src/server/skillDiscovery';

const SKILLS_DIR = fileURLToPath(new URL('../skills', import.meta.url));

test('douyin-video-publish v2.0.0 skill bundle is discoverable and documents douyin-mcp-local native publishing + fallback', () => {
  const result = readSkillDirectoryFromRoot(SKILLS_DIR, 'douyin-video-publish', 'skills/');
  expect(result.error).toBeUndefined();
  expect(result.relativeDir).toBe('douyin-video-publish');

  const files = result.files ?? [];
  const fileMap = new Map(files.map((f) => [f.path, f.content]));

  expect(fileMap.has('SKILL.md')).toBe(true);
  expect(fileMap.has('references/douyin-mcp-publish-reference.md')).toBe(true);
  expect(fileMap.has('references/browser-publish-checklist.md')).toBe(true);

  const skillMd = fileMap.get('SKILL.md')!;
  expect(skillMd).toContain('name: douyin-video-publish');
  expect(skillMd).toContain('version: 2.0.0');

  // Primary MCP tools
  for (const tool of [
    'douyin_publish_video',
    'douyin_publish_status',
    'douyin_publish_resume',
    'douyin_publish_cancel',
  ]) {
    expect(skillMd).toContain(tool);
  }

  // Primary CLI subcommands
  expect(skillMd).toContain('douyin-mcp-local publish start');
  expect(skillMd).toContain('douyin-mcp-local publish status');
  expect(skillMd).toContain('douyin-mcp-local publish resume');
  expect(skillMd).toContain('douyin-mcp-local publish cancel');

  // Full 10-state lifecycle
  for (const state of [
    'pending',
    'awaiting_auth',
    'uploading',
    'editing',
    'checking',
    'publishing',
    'published',
    'needs_intervention',
    'failed',
    'cancelled',
  ]) {
    expect(skillMd).toContain(`\`${state}\``);
  }

  // Core invariants: upstream copywriting, headed-only, idempotency, compliance, fallback link
  expect(skillMd).toContain('idempotency_key');
  expect(skillMd).toContain('--read-only');
  expect(skillMd).toContain('0700');
  expect(skillMd).toContain('references/douyin-mcp-publish-reference.md');
  expect(skillMd).toContain('references/browser-publish-checklist.md');

  const fallbackMd = fileMap.get('references/browser-publish-checklist.md')!;
  expect(fallbackMd).toContain('Fallback');
  expect(fallbackMd).toContain('creator.douyin.com/creator-micro/content/upload');
});
