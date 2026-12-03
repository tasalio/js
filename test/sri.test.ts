import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const dist = new URL('../packages/browser/dist/', import.meta.url);

it('sri.json holds the sha384 of each script build', () => {
  const sri = JSON.parse(readFileSync(new URL('sri.json', dist), 'utf8')) as Record<string, string>;
  for (const file of ['tasalio.min.js', 'tasalio-replay.min.js']) expect(sri[file]).toBe(`sha384-${createHash('sha384').update(readFileSync(new URL(file, dist))).digest('base64')}`);
});
