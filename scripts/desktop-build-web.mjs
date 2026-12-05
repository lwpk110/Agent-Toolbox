#!/usr/bin/env node
// Tauri beforeBuildCommand: build the web console with whichever bun is
// available (global, $BUN, or pnpm's platform binary on Windows).
import { findBun, run } from './desktop-tools.mjs';

run(findBun(), ['run', 'build']);
