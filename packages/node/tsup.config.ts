import { defineConfig } from 'tsup';

const external = ['@tasalio/node', /^@opentelemetry\//];
export default defineConfig({
  entry: ['src/index.ts', 'src/express.ts', 'src/fastify.ts', 'src/hono.ts', 'src/nest.ts', 'src/edge.ts', 'src/otel.ts'],
  format: ['esm', 'cjs'],
  dts: { resolve: [/^@tasalio\/core/] },
  clean: true,
  sourcemap: true,
  target: 'es2022',
  platform: 'node',
  removeNodeProtocol: false,
  noExternal: [/^@tasalio\/core/],
  external,
});
