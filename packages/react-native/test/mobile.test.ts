import { afterEach, expect, it } from 'vitest';
import * as sdk from '../src/client';
import { Ingest } from '../../../test/runner';

const disk = new Map<string, string>();
const storage = {
  getItem: async (k: string) => disk.get(k) ?? null,
  setItem: async (k: string, v: string) => void disk.set(k, v),
  removeItem: async (k: string) => void disk.delete(k),
};
const relaunch = async () => {
  await sdk.getClient()?.close(0);
  delete (globalThis as { __tasalio_rn__?: unknown }).__tasalio_rn__;
};
const offline = async (): Promise<Response> => Promise.reject(new TypeError('Network request failed'));

afterEach(async () => {
  await relaunch();
  disk.clear();
});

it('Hermes frames point at the bundle; calls before storage is read wait for it', async () => {
  const ingest = new Ingest();
  sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport }, storage, {}, [sdk.errors()]);
  sdk.screen('/users/[id]');
  const error = Object.assign(new Error('boom'), {
    stack: 'Error: boom\n    at onPress (address at index.android.bundle:1:345678)\n    at apply (native)\n    at global (address at InternalBytecode.js:1:9)\n    at load (http://10.0.2.2:8081/index.bundle?platform=android&dev=true:120:7)',
  });
  expect(sdk.captureException(error)).toBe('');
  await sdk.flush();
  const sent = ingest.wire.find((w) => w.endpoint === '/v1/errors')!.value as { exceptions: { stack: { file: string; line: number; col: number; in_app: boolean }[] }[]; context: Record<string, unknown> };
  expect(sent.exceptions[0]!.stack).toEqual([
    { file: 'http://10.0.2.2:8081/index.bundle', line: 120, col: 6, in_app: true, function: 'load' },
    { file: 'app:///InternalBytecode.js', line: 1, col: 8, in_app: false, function: 'global' },
    { file: 'app:///index.android.bundle', line: 1, col: 345677, in_app: true, function: 'onPress' },
  ]);
  expect(sent.context['$route']).toBe('/users/[id]');
  expect(ingest.wire.find((w) => w.value['name'] === '$screen')?.value['payload']).toEqual({ $screen_name: '/users/[id]' });
});

it('offline records survive a relaunch with their ids, and failed connections never drop them', async () => {
  sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: offline, flushIntervalMs: 50 }, storage, {}, []);
  sdk.track('made_offline');
  for (let i = 0; i < 4; i++) expect(await sdk.flush()).toBe(false);
  sdk.getClient()!.save();
  const device = sdk.getDeviceId();
  await relaunch();

  const ingest = new Ingest();
  const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport }, storage, {}, []);
  await c.ready;
  expect(await sdk.flush()).toBe(true);
  const sent = ingest.wire.find((w) => w.value['name'] === 'made_offline')!.value;
  expect(sent['device_id']).toBe(device);
  c.save();
  expect(disk.has('tsl_q')).toBe(false);
});

it('without storage it keeps memory and says so once', async () => {
  const warned: string[] = [];
  const logger = { debug: () => {}, info: () => {}, warn: (m: string) => warned.push(m), error: () => {} };
  const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: new Ingest().transport, logger }, Promise.resolve(undefined), {}, []);
  await c.ready;
  sdk.track('kept_in_memory');
  expect(warned.filter((m) => m.includes('no storage'))).toHaveLength(1);
  expect(await sdk.flush()).toBe(true);
});
