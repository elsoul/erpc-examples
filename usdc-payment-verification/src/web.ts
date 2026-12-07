import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { startDemoServer } from './server.ts';

const dbPath = resolve(process.env.DEMO_DB_PATH ?? 'data/example-api.sqlite');
const port = Number(process.env.DEMO_PORT ?? '4173');
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid DEMO_PORT.');
const longWaitMinutes = process.env.DEMO_LONG_WAIT_MINUTES;
// No default: set this from your own measured confirmation times.
const longWaitAfterMs = longWaitMinutes === undefined ? null : Math.round(Number(longWaitMinutes) * 60_000);
if (longWaitAfterMs !== null && (!Number.isSafeInteger(longWaitAfterMs) || longWaitAfterMs <= 0)) {
  throw new Error('DEMO_LONG_WAIT_MINUTES must be a positive number of minutes.');
}
mkdirSync(dirname(dbPath), { recursive: true });
const running = await startDemoServer({ dbPath, port, longWaitAfterMs });
console.log(`Example API: ${running.origin}/`);
console.log(`Admin:       ${running.origin}/admin`);
console.log(`Training:    ${running.origin}/training`);
console.log(`Local SQLite: ${dbPath}`);
console.log('LOCAL FIXTURES ONLY. No real wallet, private key, real signing or outbound RPC.');
console.log('The browser-wallet exercise uses an in-page mock wallet. It never connects to an installed wallet.');
console.log('Stop and rerun this command to recover the same invoice and mock chain phase.');
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await running.close();
}
process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });
