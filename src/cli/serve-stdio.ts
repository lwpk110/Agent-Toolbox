#!/usr/bin/env bun
import { mcpHeaders } from '../server/mcpCredentials';
import { runStdioBridge } from './stdioBridge.mjs';

await runStdioBridge({
  baseUrl: process.env.TOOLBOX_GATEWAY_URL || 'http://127.0.0.1:3000',
  host: process.env.TOOLBOX_HOST || '',
  credentials: mcpHeaders,
});
