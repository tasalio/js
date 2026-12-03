// Writes src/version.ts from package.json, so the $lib_version an SDK sends is its manifest's.
import { readFileSync, writeFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
writeFileSync('src/version.ts', `export const VERSION = '${version}';\n`);
