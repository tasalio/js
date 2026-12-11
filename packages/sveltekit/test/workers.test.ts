import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@tasalio/node', () => import('../../node/src/edge'));

import { getClient } from '@tasalio/node';
import { onRequest } from '../../astro/src/middleware';
import { tasalio } from '../src/index';

const transport = async () => new Response('{}', { status: 202 });
const platform = { env: { TASALIO_KEY: 'tsl_sk_workers', TASALIO_HOST: 'https://ingest.invalid' }, ctx: { waitUntil: () => undefined } };

afterEach(async () => {
  await getClient()?.close(0);
  delete (globalThis as { __tasalio_edge__?: unknown }).__tasalio_edge__;
  vi.unstubAllEnvs();
});

it('SvelteKit and Astro on Workers start from the env binding on the first request when process.env has no key', async () => {
  vi.stubEnv('TASALIO_KEY', '');
  const { handle } = tasalio({ host: 'https://ingest.test', transport });
  expect(getClient()).toBeUndefined();
  const res = await handle({ event: { request: new Request('https://app.test/'), route: { id: '/' }, platform }, resolve: async () => new Response('ok') });
  expect(await res.text()).toBe('ok');
  expect(getClient()?.o.key).toBe('tsl_sk_workers');

  await getClient()!.close(0);
  delete (globalThis as { __tasalio_edge__?: unknown }).__tasalio_edge__;
  const context = { isPrerendered: false, routePattern: '/', request: new Request('https://app.test/'), locals: { runtime: platform } };
  await onRequest(context as never, async () => new Response('ok'));
  expect(getClient()?.o.key).toBe('tsl_sk_workers');
});
