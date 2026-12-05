#!/usr/bin/env node
// Compile server.ts into the Tauri sidecar:
//   src-tauri/binaries/agent-toolbox-gateway-<target-triple>[.exe]
// Usage: node scripts/build-desktop-sidecar.mjs [target-triple]
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, bunTarget, findBun, run, targetTriple } from './desktop-tools.mjs';

const triple = process.argv[2] || targetTriple();
const windows = triple.includes('windows');
const outfile = path.join(ROOT, 'src-tauri', 'binaries', `agent-toolbox-gateway-${triple}${windows ? '.exe' : ''}`);
fs.mkdirSync(path.dirname(outfile), { recursive: true });

const args = [
  'build',
  '--compile',
  '--define', 'process.env.NODE_ENV="production"',
  '--external', 'vite',
];
const target = bunTarget(triple);
if (target) args.push(`--target=${target}`);
if (windows) args.push('--windows-hide-console');
args.push('server.ts', '--outfile', outfile);

run(findBun(), args);
if (!fs.existsSync(outfile)) {
  console.error(`Sidecar was not created: ${outfile}`);
  process.exit(1);
}
console.log(`Sidecar: ${outfile} (${fs.statSync(outfile).size} bytes)`);
