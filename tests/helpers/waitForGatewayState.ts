import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export async function waitForGatewayState(file: string, matches: (state: any) => boolean) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    let state;
    try {
      state = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (state && matches(state)) return;
    await delay(25);
  }
  throw new Error(`Timed out waiting for the gateway to persist ${file}`);
}
