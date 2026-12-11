import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@tasalio/node', () => import('../../node/src/index'));

import { flush, getClient, init } from '@tasalio/node';
import plugin from '../src/server';

const errors: Record<string, unknown>[] = [];
const transport = async (url: string, init: RequestInit) => {
  const body = init.body instanceof Uint8Array ? gunzipSync(init.body).toString() : String(init.body);
  if (new URL(url).pathname === '/v1/errors') errors.push(...(JSON.parse(body) as { errors: Record<string, unknown>[] }).errors);
  return new Response('{}', { status: 202 });
};

afterEach(async () => {
  await getClient()?.close(0);
  delete (globalThis as { __tasalio_node__?: unknown }).__tasalio_node__;
  errors.length = 0;
});

it('takes the Nitro 2 and Nitro 3 event, hook and error shapes', async () => {
  init({ key: 'tsl_sk_test', host: 'https://ingest.test', transport, processHandlers: false, contextLines: 0 });
  const hooks: Record<string, (...a: any[]) => unknown> = {};
  let middleware!: (event: object, next: () => Promise<unknown>) => unknown;
  plugin({ h3: { use: (fn) => (middleware = fn as never) }, hooks: { hook: (name, fn) => (hooks[name] = fn) } });
  const v3 = { req: new Request('https://app.test/users/1', { headers: { baggage: 'tasalio.device_id=d3' } }), res: {}, context: { matchedRoute: { route: '/users/:id' } } };
  const failed = Object.assign(new Error('v3 down'), { status: 503 });
  await expect(middleware(v3, () => Promise.reject(failed))).rejects.toBe(failed);
  hooks['error']!(Object.assign(new Error('v3 missing'), { status: 404 }), { event: v3 });
  expect(typeof hooks['response']).toBe('function');

  const app2 = { h3App: { handler: async (): Promise<unknown> => Promise.reject(Object.assign(new Error('v2 down'), { statusCode: 500 })) } };
  plugin({ ...app2, hooks: { hook: (name, fn) => (hooks[name] = fn) } });
  const v2 = { method: 'GET', path: '/old', node: { req: { headers: { baggage: 'tasalio.device_id=d2' } }, res: { statusCode: 200 } }, context: { matchedRoute: { path: '/old' } } };
  await expect(app2.h3App.handler(v2 as never)).rejects.toThrow('v2 down');
  expect(typeof hooks['afterResponse']).toBe('function');

  await flush();
  expect(errors.map((e) => [(e['exceptions'] as { value: string }[])[0]!.value, e['device_id']])).toEqual([
    ['v3 down', 'd3'],
    ['v2 down', 'd2'],
  ]);
});
