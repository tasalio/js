// Runs every e2e app (or those named) against the spec's mock ingest: node e2e/run.mjs [app...]
import { readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { freePort, start, stop } from './lib.mjs';

const spec = process.env.TASALIO_SPEC ?? join(import.meta.dirname, '../../spec');
const apps = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(join(import.meta.dirname, 'apps'));
const port = await freePort();
const INGEST = `http://localhost:${port}`;
const ingest = await start('node', [join(spec, 'mock-ingest/server.mjs'), String(port)], { ready: /mock ingest/ });
let failed = 0;
for (const app of apps) {
  await fetch(`${INGEST}/__reset`, { method: 'POST' });
  const started = Date.now();
  const code = await new Promise((resolve) => spawn('node', ['test.mjs'], { cwd: join(import.meta.dirname, 'apps', app), stdio: 'inherit', env: { ...process.env, INGEST } }).on('exit', resolve));
  console.log(`${code === 0 ? 'PASS' : 'FAIL'} ${app} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  if (code !== 0) failed++;
}
stop(ingest);
process.exit(failed ? 1 : 0);
