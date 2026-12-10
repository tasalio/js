import { afterEach, expect, it, vi } from 'vitest';

const rn = vi.hoisted(() => {
  const fresh = () => ({
    AppState: { currentState: 'active' as string, change: undefined as ((s: string) => void) | undefined, addEventListener(_: string, fn: (s: string) => void) {
      this.change = fn;
      return { remove: () => undefined };
    } },
    Dimensions: { size: { width: 390, height: 844 }, get(_: string) {
      return this.size;
    } },
    Platform: { OS: 'ios', Version: '18.0' as string | number, constants: {} as Record<string, unknown>, isPad: false },
  });
  return Object.assign(fresh(), { reset: (r: object) => Object.assign(r, fresh()) });
});
vi.mock('react-native', () => rn);
import * as sdk from '../src/client';
import { init } from '../src/index';
import { Ingest } from '../../../test/runner';
import manifest from '../package.json';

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
  rn.reset(rn);
  delete (globalThis as { expo?: unknown }).expo;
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
    { file: 'app:///node_modules/hermes/InternalBytecode.js', line: 1, col: 9, in_app: false, function: 'global' },
    { file: 'app:///index.android.bundle', line: 1, col: 345678, in_app: true, function: 'onPress' },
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

type Handler = (e: unknown, fatal?: boolean) => void;
const errorUtils = () => {
  let current: Handler = () => undefined;
  const g = globalThis as { ErrorUtils?: unknown };
  g.ErrorUtils = { getGlobalHandler: () => current, setGlobalHandler: (fn: Handler) => void (current = fn) };
  return { fire: (e: unknown, fatal?: boolean) => current(e, fatal), set: (fn: Handler) => void (current = fn) };
};

it('a crash before storage is read is sent once it is, and React Native hears of it after the queue is written', async () => {
  const eu = errorUtils();
  const forwarded: unknown[] = [];
  eu.set((e) => forwarded.push(e));
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const slow = { ...storage, getItem: async (k: string) => (await gate, storage.getItem(k)) };
  const writes: string[] = [];
  const watched = { ...slow, setItem: async (k: string, v: string) => (writes.push(k), storage.setItem(k, v)) };
  const ingest = new Ingest();
  sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport }, watched, {}, [sdk.errors()]);
  const boom = new Error('at startup');
  eu.fire(boom, true);
  expect(forwarded).toEqual([]);
  open();
  for (let i = 0; i < 50 && !forwarded.length; i++) await new Promise((r) => setTimeout(r, 10));
  expect(forwarded).toEqual([boom]);
  expect(writes).toContain('tsl_q');
  expect(ingest.wire.find((w) => w.endpoint === '/v1/errors')?.value['level']).toBe('fatal');
});

it('a React 19 render crash that skips ErrorUtils is captured once and passed on once', async () => {
  errorUtils();
  const calls: unknown[] = [];
  const manager = { handleException: (e: unknown) => void calls.push(e) };
  const ingest = new Ingest();
  const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport }, storage, {}, [sdk.errors(manager)]);
  await c.loaded;
  const boom = new Error('render');
  manager.handleException(boom, true);
  for (let i = 0; i < 50 && !calls.length; i++) await new Promise((r) => setTimeout(r, 10));
  manager.handleException(boom, true);
  expect(calls).toEqual([boom, boom]);
  expect(ingest.wire.filter((w) => w.endpoint === '/v1/errors')).toHaveLength(1);
  await relaunch();
  expect(manager.handleException).not.toBe(undefined);
});

it('each cold start is a new session; the device stays', async () => {
  sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: new Ingest().transport }, storage, {}, []);
  await sdk.getClient()!.loaded;
  const [device, session] = [sdk.getDeviceId(), sdk.getSessionId()];
  await relaunch();
  sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: new Ingest().transport }, storage, {}, []);
  await sdk.getClient()!.loaded;
  expect(sdk.getDeviceId()).toBe(device);
  expect(sdk.getSessionId()).not.toBe(session);
});

it('one bundle, one debug id: every bundle frame gets it, iOS frames name main.jsbundle', async () => {
  const g = globalThis as { _tasalioDebugIds?: Record<string, string> };
  g._tasalioDebugIds = { 'Error\n    at premodule (address at /var/hashed/abc.hbc:1:1)': 'd-1' };
  const ingest = new Ingest();
  const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport }, storage, { $os: 'iOS' }, []);
  await c.loaded;
  sdk.captureException(Object.assign(new Error('x'), { stack: 'Error: x\n    at f (address at /data/updates/0a1b.hbc:1:10)' }));
  await sdk.flush();
  delete g._tasalioDebugIds;
  const frame = (ingest.wire[0]!.value as { exceptions: { stack: Record<string, unknown>[] }[] }).exceptions[0]!.stack[0];
  expect(frame).toMatchObject({ file: 'app:///main.jsbundle', col: 10, debug_id: 'd-1' });
});

it('React Navigation: the same screen with new params counts, nothing is read before ready', async () => {
  const ingest = new Ingest();
  const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport }, storage, {}, []);
  await c.loaded;
  let ready = false;
  let route = { name: 'User', key: 'User-1' };
  let listener = () => undefined as void;
  const ref = { isReady: () => ready, getCurrentRoute: () => (ready ? route : (() => { throw new Error('not ready'); })()), addListener: (_: 'state', fn: () => void) => ((listener = fn), () => undefined) };
  sdk.trackNavigation(ref);
  ready = true;
  listener();
  route = { name: 'User', key: 'User-2' };
  listener();
  listener();
  await sdk.flush();
  expect(ingest.wire.filter((w) => w.value['name'] === '$screen')).toHaveLength(2);
});

it('fetch over XMLHttpRequest sends one traceparent and one breadcrumb', async () => {
  const g = globalThis as Record<string, unknown>;
  const headers: string[][] = [];
  class XHR {
    status = 200;
    private on: Record<string, () => void> = {};
    open() {}
    setRequestHeader(k: string, v: string) {
      headers.push([k, v]);
    }
    addEventListener(t: string, fn: () => void) {
      this.on[t] = fn;
    }
    send() {
      this.on['loadend']?.();
    }
  }
  const polyfill = Object.assign((url: string) => new Promise((r) => {
    const x = new (g['XMLHttpRequest'] as typeof XHR)();
    (x.open as (m: string, u: string) => void)('GET', url);
    x.send();
    r({ status: 200, url });
  }), { polyfill: true });
  Object.assign(g, { window: g, XMLHttpRequest: XHR, fetch: polyfill });
  try {
    const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: new Ingest().transport, tracePropagationTargets: ['api.test'] }, storage, {}, [sdk.network()]);
    await c.loaded;
    await (g['fetch'] as typeof polyfill)('https://u:p@api.test/y/48213?token=abc');
    expect(headers.filter(([k]) => k === 'traceparent')).toHaveLength(1);
    expect(c.page.crumbs.filter((b) => b.category === 'fetch').map((b) => b.data!['url'])).toEqual(['https://api.test/y/*']);
  } finally {
    for (const k of ['window', 'XMLHttpRequest', 'fetch']) delete g[k];
  }
});

it('a failing ingest never reaches the app: down, slow, 500, 429, 413, garbage', async () => {
  const faults = [
    () => Promise.reject(new TypeError('Network request failed')),
    () => new Promise<Response>(() => undefined),
    async () => new Response('oops', { status: 500 }),
    async () => new Response('', { status: 429 }),
    async () => new Response('', { status: 413 }),
    async () => new Response('\u0000{', { status: 200 }),
  ];
  const unhandled: unknown[] = [];
  const catcher = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', catcher);
  try {
    for (const transport of faults) {
      const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport, flushIntervalMs: 50 }, storage, {}, []);
      await c.loaded;
      const t = performance.now();
      for (let i = 0; i < 50; i++) (sdk.track('fault', { i }), sdk.captureException(new Error(`f ${i}`)));
      expect(performance.now() - t).toBeLessThan(250);
      await Promise.race([sdk.flush(), new Promise((r) => setTimeout(r, 200))]);
      await relaunch();
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', catcher);
  }
});

it('Hermes frames match the registry by bundle file', async () => {
  const g = globalThis as { _tasalioDebugIds?: Record<string, string> };
  g._tasalioDebugIds = {
    'Error\n    at global (address at index.android.bundle:1:1)': 'android-id',
    'Error\n    at global (address at other.bundle:1:1)': 'other-id',
  };
  const ingest = new Ingest();
  const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport }, storage, { $os: 'Android' }, []);
  await c.loaded;
  sdk.captureException(Object.assign(new Error('x'), { stack: 'Error: x\n    at f (address at index.android.bundle:1:345)' }));
  await sdk.flush();
  delete g._tasalioDebugIds;
  const frame = (ingest.wire[0]!.value as { exceptions: { stack: Record<string, unknown>[] }[] }).exceptions[0]!.stack[0];
  expect(frame).toMatchObject({ file: 'app:///index.android.bundle', col: 345, debug_id: 'android-id' });
});

it('the release is <version>+<build>, as the CLI uploads, and an EAS Update keeps it', async () => {
  const g = globalThis as { expo?: unknown };
  g.expo = { modules: { ExpoApplication: { nativeApplicationVersion: '1.4.0', nativeBuildVersion: '57' }, ExpoUpdates: { isEmbeddedLaunch: false, updateId: 'ABC-123' } } };
  try {
    const { init } = await import('../src/index');
    const c = init({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: new Ingest().transport, persistence: 'memory' });
    await c.loaded;
    expect(c.o.release).toBe('1.4.0+57');
    expect((c as unknown as { info: Record<string, unknown> }).info['$update_id']).toBe('abc-123');
  } finally {
    delete g.expo;
  }
});

it('with no storage given it uses the AsyncStorage the app installed, which the manifest names as an optional peer', async () => {
  vi.doMock('@react-native-async-storage/async-storage', () => ({ default: storage }));
  const warned: string[] = [];
  const logger = { debug: () => {}, info: () => {}, warn: (m: string) => warned.push(m), error: () => {} };
  const { init } = await import('../src/index');
  const c = init({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: new Ingest().transport, defaultIntegrations: false, logger });
  await c.loaded;
  sdk.identify('u1');
  await vi.waitFor(() => expect(disk.get('tsl_uid')).toContain('u1'));
  expect(warned).toEqual([]);

  const name = '@react-native-async-storage/async-storage';
  expect(manifest.peerDependencies).toHaveProperty([name]);
  expect(manifest.peerDependenciesMeta[name]).toEqual({ optional: true });
});

it('an Android tablet is a tablet: smallest width of 600 dp or more, or Expo calling it one', async () => {
  const device = (width: number, height: number, deviceType?: number) => {
    rn.Platform = { OS: 'android', Version: 34, constants: { Release: '14', uiMode: 'normal' }, isPad: false };
    rn.Dimensions.size = { width, height };
    (globalThis as { expo?: unknown }).expo = deviceType ? { modules: { ExpoDevice: { deviceType } } } : undefined;
    return init({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: new Ingest().transport, storage, defaultIntegrations: false }).context()['$device'];
  };
  expect(device(800, 1280)).toBe('tablet');
  await relaunch();
  expect(device(412, 915)).toBe('mobile');
  await relaunch();
  expect(device(500, 800, 2)).toBe('tablet');
});

it('a launch in the background sends its first $app_open as not from the background', async () => {
  rn.AppState.currentState = 'background';
  const ingest = new Ingest();
  const c = init({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport, storage });
  await c.ready;
  rn.AppState.change!('active');
  rn.AppState.change!('background');
  rn.AppState.change!('active');
  await sdk.flush();
  expect(ingest.wire.filter((w) => w.value['name'] === '$app_open').map((w) => (w.value['payload'] as Record<string, unknown>)['$from_background'])).toEqual([false, true]);
});
