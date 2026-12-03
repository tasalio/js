import { defineConfig } from 'tsup';

const shared = { format: ['esm', 'cjs'], dts: true, sourcemap: true, target: 'es2022', external: [/^@tasalio\//, 'react', 'next'] } as const;
export default defineConfig([
  { ...shared, entry: ['src/index.ts'], clean: true },
  { ...shared, entry: ['src/client.ts'], banner: { js: "'use client';" } },
]);
