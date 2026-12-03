// Gzipped size of what an app ships, bundled and minified from the built packages. Fails over budget.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const dist = new URL('../packages/browser/dist/', import.meta.url).pathname;
const bundle = async (code, splitting = false) => {
  const out = await build({ stdin: { contents: code, resolveDir: dist, loader: 'js' }, bundle: true, minify: true, format: 'esm', target: 'es2020', write: false, splitting, outdir: '/out', logLevel: 'error' });
  return out.outputFiles.filter((f) => f.path.endsWith('.js')).map((f) => gzipSync(f.contents, { level: 9 }).length);
};
const sum = (list) => list.reduce((a, b) => a + b, 0);
const kb = (n) => `${(n / 1024).toFixed(2)} KB`;

const core = sum(await bundle(`import { createClient, pageviews, track, identify } from './index.js'; createClient({ integrations: [pageviews()] }); track('a'); identify('u');`));
const errors = sum(await bundle(`import { init, track, identify, captureException } from './index.js'; init({}); track('a'); identify('u'); captureException(1);`));
const vitals = sum(await bundle(`import { init } from './index.js'; import { webVitals } from './web-vitals.js'; init({ integrations: [webVitals()] });`)) - errors;
const replayLazy = Math.max(...(await bundle(`import { init } from './index.js'; import { replay } from './replay.js'; init({ integrations: [replay()] });`, true)));
const iife = gzipSync(readFileSync(dist + 'tasalio.min.js'), { level: 9 }).length;

// [name, size, target KB, ceiling KB]. The ceiling fails CI; a target not yet met is printed with the gap.
let failed = false;
for (const [name, size, target, ceiling = target] of [
  ['core (createClient + pageviews)', core, 8, 13.5],
  ['with errors (init)', errors, 14, 17.5],
  ['web vitals, added', vitals, 3, 4.75],
  ['replay, lazy chunk', replayLazy, 26],
  ['IIFE tasalio.min.js', iife, 20],
]) {
  const over = size > ceiling * 1024;
  failed ||= over;
  const gap = size > target * 1024 ? `  target missed by ${kb(size - target * 1024)}` : '';
  console.log(`${over ? 'FAIL' : 'ok  '} ${name.padEnd(34)} ${kb(size).padStart(9)} / ${target} KB${gap}`);
}
process.exit(failed ? 1 : 0);
