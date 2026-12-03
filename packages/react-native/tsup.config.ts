import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/expo-router.ts'],
  format: ['esm', 'cjs'],
  dts: { resolve: [/^@tasalio\/core/] },
  clean: true,
  sourcemap: true,
  target: 'es2020',
  noExternal: [/^@tasalio\/core/],
  external: ['@tasalio/react-native', 'react', 'react-native', 'expo-router', '@react-native-async-storage/async-storage'],
});
