import { defineConfig } from 'tsup';

const shared = { target: 'es2020', platform: 'browser', sourcemap: true, noExternal: [/^@tasalio\/core/, /rrweb/, 'web-vitals'] } as const;

export default defineConfig([
  { ...shared, entry: ['src/index.ts', 'src/react.tsx', 'src/vue.ts', 'src/angular.ts', 'src/replay.ts', 'src/web-vitals.ts'], format: ['esm'], dts: { resolve: [/^@tasalio\/core/] }, splitting: true, clean: true, external: ['react', 'vue', /^@angular\//, '@tasalio/browser'] },
  { ...shared, entry: ['src/index.ts', 'src/react.tsx', 'src/vue.ts', 'src/angular.ts', 'src/replay.ts', 'src/web-vitals.ts'], format: ['cjs'], dts: { resolve: [/^@tasalio\/core/] }, external: ['react', 'vue', /^@angular\//, '@tasalio/browser'] },
  { ...shared, entry: { tasalio: 'src/global.ts', 'tasalio-replay': 'src/replay-global.ts' }, format: ['iife'], minify: true, outExtension: () => ({ js: '.min.js' }) },
]);
