#!/usr/bin/env bun
import { probeDaemonHealth, readDaemonLock } from '../server/daemonLock';
import { mcpHeaders } from '../server/mcpCredentials';
import { runStdioBridge } from './stdioBridge.mjs';

const explicitUrl = process.env.TOOLBOX_GATEWAY_URL;
const fallbackUrl = explicitUrl || 'http://127.0.0.1:3000';

await runStdioBridge({
  baseUrl: fallbackUrl,
  resolveBaseUrl: explicitUrl
    ? undefined
    : async () => {
        const lock = readDaemonLock();
        if (lock && (await probeDaemonHealth(lock.port))) {
          return `http://127.0.0.1:${lock.port}`;
        }
        return fallbackUrl;
      },
  host: process.env.TOOLBOX_HOST || '',
  bot: process.env.TOOLBOX_BOT || '',
  transport: 'stdio',
  credentials: mcpHeaders,
});
