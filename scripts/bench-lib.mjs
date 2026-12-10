// What the two benches share: `--root <dir>` measures another checkout's build, `--json <file>` keeps the numbers,
// and `--base <file>` gates on them as spec section 27 says: a timing fails at twice the base, a counter at the base plus 10%.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
export const root = resolve(arg('root') ?? new URL('..', import.meta.url).pathname);

/** `rows` is [label, key, value, unit, 'timing' | 'counter', budget?]. Prints them (`over` is past the spec's budget on this machine), writes `--json`, and exits 1 past `--base`. */
export function report(rows) {
  const base = arg('base') ? JSON.parse(readFileSync(arg('base'), 'utf8')) : undefined;
  let failed = false;
  for (const [label, key, value, unit, kind, budget] of rows) {
    const was = base?.[key];
    const limit = was === undefined ? Infinity : kind === 'timing' ? Math.max(was, 0) * 2 : was * 1.1;
    // A timing too small to measure twice the same way is not a regression.
    const over = value > limit && (kind === 'counter' || value - was > 0.05 * (budget ?? value));
    failed ||= over;
    const shown = `${Number(value.toFixed(value < 10 ? 2 : 0)).toLocaleString('en')} ${unit}`;
    console.log(`${over ? 'FAIL' : value > budget ? 'over' : 'ok  '} ${label.padEnd(52)} ${shown.padStart(14)}${budget === undefined ? '' : `   budget ${budget.toLocaleString('en')} ${unit}`}${was === undefined ? '' : `   base ${Number(was.toFixed(2))}`}`);
  }
  if (arg('json')) writeFileSync(arg('json'), JSON.stringify(Object.fromEntries(rows.map((r) => [r[1], r[2]])), null, 2));
  process.exit(failed ? 1 : 0);
}
