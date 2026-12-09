import { defineConfig } from 'tsup';

const shared = { format: ['esm', 'cjs'], dts: true, sourcemap: true, target: 'es2022', external: [/^@tasalio\//, 'react', 'next', '@vercel/otel'] } as const;
export default defineConfig([
  { ...shared, entry: ['src/index.ts', 'src/otel.ts', 'src/replay.ts', 'src/web-vitals.ts'] },
  { ...shared, entry: ['src/client.ts'], banner: { js: "'use client';" } },
]);
