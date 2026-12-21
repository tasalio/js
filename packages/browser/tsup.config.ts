import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const shared = { target: 'es2020', platform: 'browser', sourcemap: true, noExternal: [/^@tasalio\/core/, /rrweb/] } as const;

const sri = (files: string[]) =>
  writeFileSync('dist/sri.json', JSON.stringify(Object.fromEntries(files.map((f) => [f, `sha384-${createHash('sha384').update(readFileSync(`dist/${f}`)).digest('base64')}`])), null, 2) + '\n');

export default defineConfig([
  { ...shared, entry: ['src/index.ts', 'src/react.tsx', 'src/vue.ts', 'src/angular.ts', 'src/replay.ts', 'src/web-vitals.ts', 'src/console-logs.ts'], format: ['esm'], dts: { resolve: [/^@tasalio\/core/] }, splitting: true, external: ['react', 'vue', /^@angular\//, '@tasalio/browser'] },
  { ...shared, entry: ['src/index.ts', 'src/react.tsx', 'src/vue.ts', 'src/angular.ts', 'src/replay.ts', 'src/web-vitals.ts', 'src/console-logs.ts'], format: ['cjs'], dts: { resolve: [/^@tasalio\/core/] }, external: ['react', 'vue', /^@angular\//, '@tasalio/browser'] },
  { ...shared, entry: { tasalio: 'src/global.ts', 'tasalio-replay': 'src/replay-global.ts' }, format: ['iife'], minify: true, outExtension: () => ({ js: '.min.js' }), onSuccess: async () => sri(['tasalio.min.js', 'tasalio-replay.min.js']) },
]);
