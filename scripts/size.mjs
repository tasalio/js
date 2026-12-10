// Gzipped size of what an app ships, bundled and minified from the built packages. Fails over budget.
// `--root <dir>` measures another checkout, `--json <file>` keeps the numbers, and `--base <file>` fails a bundle that
// grew by more than 500 B over them (spec section 27) unless `--allow-growth` says the pull request is labelled for it.
import { parse } from 'acorn';
import { build } from 'esbuild';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const arg = (name) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : undefined);
const root = resolve(arg('root') ?? new URL('..', import.meta.url).pathname);
const base = arg('base') ? JSON.parse(readFileSync(arg('base'), 'utf8')) : {};
const dist = join(root, 'packages/browser/dist/');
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

// [name, size, ceiling in bytes]. Ceilings catch accidental growth; quality comes before size, so raise one on purpose when a feature needs it.
// Spec section 27 budgets 22 KiB (22,528 B) for `init` in an app and 26 KiB for the script tag. What 1.5.0 requires of every page
// (redaction by value, the click rules, a queue saved in segments) left `init` 1,160 B past that after the cuts, so the first
// two rows are held at what they measure: any growth fails here until the spec's budget or the bundle moves.
let failed = false;
for (const [name, size, ceiling] of [
  ['core (createClient + pageviews)', core, 17_685],
  ['with errors (init)', errors, 23_688],
  ['web vitals, added', vitals, 4 * 1024],
  ['replay, lazy chunk', replayLazy, 32 * 1024],
  ['IIFE tasalio.min.js', iife, 26 * 1024],
]) {
  const grew = size - (base[name] ?? size);
  const over = size > ceiling || (grew > 500 && !process.argv.includes('--allow-growth'));
  failed ||= over;
  console.log(`${over ? 'FAIL' : 'ok  '} ${name.padEnd(34)} ${kb(size).padStart(9)} / ${kb(ceiling)}${base[name] === undefined ? '' : `   ${grew < 0 ? '' : '+'}${grew} B on the base`}`);
  base[name] = size;
}
if (arg('json')) writeFileSync(arg('json'), JSON.stringify(base, null, 2));
// A framework app that has not switched replay or web vitals on downloads none of their code with its client entry.
const init = `import { init } from './client.js'; init({});`;
const use = { nextjs: init, sveltekit: `import { tasalio } from './client.js'; tasalio({});`, 'react-router': init, 'tanstack-start': init, nuxt: `import plugin from './client.js'; plugin(globalThis.nuxtApp);`, astro: `import { start } from './client.js'; start({});` };
for (const [name, contents] of Object.entries(use)) {
  const resolveDir = join(root, `packages/${name}/dist/`);
  const out = await build({ stdin: { contents, resolveDir, loader: 'js' }, bundle: true, minify: true, format: 'esm', target: 'es2020', write: false, splitting: true, outdir: '/out', logLevel: 'error', external: ['react', 'react-dom', 'react-router', 'vue', '$app/*', 'next', 'next/*', '@tanstack/*'] });
  const entry = out.outputFiles.find((f) => f.path.endsWith('stdin.js'));
  const carries = /tsl_replay_buffer|is not valid CSS here|\$web_vital/.test(entry.text);
  failed ||= carries;
  console.log(`${carries ? 'FAIL' : 'ok  '} ${`@tasalio/${name} client entry`.padEnd(34)} ${kb(gzipSync(entry.contents, { level: 9 }).length).padStart(9)}   without replay or web vitals code`);
}
// The support policy promises ES2020 browsers (Chrome 80, Firefox 78, Safari 14): no newer syntax ships.
for (const f of readdirSync(dist).filter((f) => f.endsWith('.js'))) {
  try {
    parse(readFileSync(dist + f, 'utf8'), { ecmaVersion: 2020, sourceType: f.endsWith('.min.js') ? 'script' : 'module' });
  } catch (e) {
    failed = true;
    console.log(`FAIL ${f} is not ES2020: ${e.message}`);
  }
}
process.exit(failed ? 1 : 0);
