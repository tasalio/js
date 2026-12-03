import { fileURLToPath } from 'node:url';

interface Nuxt {
  options: {
    runtimeConfig: { public: Record<string, unknown> };
    plugins: unknown[];
    nitro: { plugins?: string[] };
  };
}

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));

/**
 * `modules: ['@tasalio/nuxt']` in nuxt.config. The browser reads `runtimeConfig.public.tasalio`
 * (`NUXT_PUBLIC_TASALIO_KEY`, the public key); the server reads `TASALIO_KEY` (the secret key).
 */
export default function tasalio(_options: unknown, nuxt: Nuxt): void {
  const pub = nuxt.options.runtimeConfig.public;
  pub['tasalio'] = { key: '', host: '', ...(pub['tasalio'] as object | undefined) };
  nuxt.options.plugins.push({ src: here('./client.js'), mode: 'client' });
  nuxt.options.nitro.plugins = [...(nuxt.options.nitro.plugins ?? []), here('./server.js')];
}
