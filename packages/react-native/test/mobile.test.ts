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
    Linking: { initial: null as string | null, open: undefined as ((e: { url: string }) => void) | undefined, getInitialURL() {
      return Promise.resolve(this.initial);
    }, addEventListener(_: string, fn: (e: { url: string }) => void) {
      this.open = fn;
      return { remove: () => undefined };
    } },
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

/** React Native's fetch, which runs over XMLHttpRequest; the SDK patches the class once, so every test shares it. */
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
  const x = new ((globalThis as Record<string, unknown>)['XMLHttpRequest'] as typeof XHR)();
  (x.open as (m: string, u: string) => void)('GET', url);
  x.send();
  r({ status: 200, url });
}), { polyfill: true });
const overXhr = () => ((headers.length = 0), Object.assign(globalThis, { window: globalThis, XMLHttpRequest: XHR, fetch: polyfill }));
const unXhr = () => ['window', 'XMLHttpRequest', 'fetch'].forEach((k) => delete (globalThis as Record<string, unknown>)[k]);

it('fetch over XMLHttpRequest sends one traceparent, naming the span the screen\'s records carry, one breadcrumb, and no empty baggage', async () => {
  const g = globalThis as Record<string, unknown>;
  overXhr();
  try {
    const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: new Ingest().transport, tracePropagationTargets: ['api.test'] }, storage, {}, [sdk.network()]);
    await c.loaded;
    await (g['fetch'] as typeof polyfill)('https://u:p@api.test/y/48213?token=abc');
    expect(headers.filter(([k]) => k === 'traceparent')).toEqual([['traceparent', `00-${c.page.trace.t}-${c.page.trace.s}-01`]]);
    expect(headers.filter(([k]) => k === 'baggage')).toHaveLength(1);
    expect(c.page.crumbs.filter((b) => b.category === 'fetch').map((b) => b.data!['url'])).toEqual(['https://api.test/y/*']);
    sdk.optOut();
    headers.length = 0;
    await (g['fetch'] as typeof polyfill)('https://api.test/z');
    expect(headers.map(([k]) => k)).toEqual(['traceparent']);
  } finally {
    unXhr();
  }
});

it('a screen event carries the span its requests name as parent, and a new session starts a new trace', async () => {
  overXhr();
  try {
    const ingest = new Ingest();
    const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport, tracePropagationTargets: ['api.test'] }, storage, {}, [sdk.network()]);
    await c.loaded;
    const parent = async () => (await ((globalThis as Record<string, unknown>)['fetch'] as typeof polyfill)('https://api.test/x'), headers.filter(([k]) => k === 'traceparent').at(-1)![1]!.split('-'));
    sdk.screen('Home');

    const [, t, s] = await parent();
    await sdk.flush();
    expect(ingest.wire.find((w) => w.value['name'] === '$screen')?.value).toMatchObject({ trace_id: t, span_id: s });
    sdk.reset();
    expect((await parent())[1]).not.toBe(t);
  } finally {
    unXhr();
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

it('in the background what the app captures extends no session; in front it does', async () => {
  const c = init({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: new Ingest().transport, storage });
  await c.ready;
  const touch = vi.spyOn(c, 'session');
  rn.AppState.change!('background');
  sdk.track('background work');
  expect(touch).toHaveBeenLastCalledWith(false);
  rn.AppState.change!('active');
  sdk.track('tapped');
  expect(touch).toHaveBeenLastCalledWith(true);
});

it('init reads no key from the environment: Expo inlines EXPO_PUBLIC_* in the app\'s files only', () => {
  vi.stubEnv('EXPO_PUBLIC_TASALIO_KEY', 'tsl_pk_env');
  expect(init({ host: 'https://ingest.test', storage }).o.key).toBe('');
  vi.unstubAllEnvs();
});

it('a device stored before versions were kept is no new install; an opt-out forgets the version', async () => {
  disk.set('tsl_did', '0f6c2a4e-1b3d-4c5e-8f7a-9b0c1d2e3f4a');
  const ingest = new Ingest();
  const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport }, storage, { $app_version: '2.0.0', $app_build: '41' }, [sdk.launches()]);
  await c.ready;
  await sdk.flush();
  expect(ingest.wire.map((w) => w.value['name'])).toEqual([]);
  expect(disk.get('tsl_app')).toBe('["2.0.0","41"]');
  sdk.optOut();
  expect(disk.has('tsl_app')).toBe(false);
});

it('the link the app was opened by and each one after are $deep_link', async () => {
  rn.Linking.initial = 'myapp://orders/9f8e7d6c5b4a39281706?utm_source=push';
  const ingest = new Ingest();
  const c = init({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport, storage });
  await c.ready;
  rn.Linking.open!({ url: 'https://app.test/invite/7f3a9c2e1b7d4f6088aa?code=x' });
  await sdk.flush();
  expect(ingest.wire.filter((w) => w.value['name'] === '$deep_link').map((w) => [(w.value['payload'] as Record<string, unknown>)['$url'], (w.value['context'] as Record<string, unknown>)['utm_source']])).toEqual([
    ['myapp://orders/*', 'push'],
    ['https://app.test/invite/*', undefined],
  ]);
});

it('sends at most 50 records in a request', async () => {
  const ingest = new Ingest();
  sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport, persistence: 'memory', flushAt: 1000 }, undefined, {}, []);
  for (let i = 0; i < 80; i++) sdk.track('tapped', { i });
  await sdk.flush();
  expect(ingest.requests.filter((r) => r.path === '/v1/batch').map((r) => (r.json!['batch'] as unknown[]).length)).toEqual([50, 30]);
});

it('a screen that is a path or a deep link is reduced like a page, after its campaign is read; a name stays', async () => {
  const ingest = new Ingest();
  sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport, persistence: 'memory' }, undefined, {}, []);
  sdk.screen('/orders/9f8e7d6c5b4a39281706?ref=mail&utm_source=newsletter');
  sdk.screen('myapp://login/magic/7f3a9c2e1b7d4f6088aa?token=abc&utm_campaign=spring');
  sdk.screen('CheckoutScreen');
  sdk.track('after');
  await sdk.flush();
  expect(ingest.wire.filter((w) => w.value['name'] === '$screen').map((w) => w.value['payload'])).toEqual([
    { $screen_name: '/orders/*', utm_source: 'newsletter' },
    { $screen_name: 'myapp://login/magic/*', utm_campaign: 'spring' },
    { $screen_name: 'CheckoutScreen' },
  ]);
  expect(JSON.stringify(ingest.wire)).not.toMatch(/9f8e7d|7f3a9c|token=abc/);
  expect((ingest.wire.find((w) => w.value['name'] === 'after')!.value['context'] as Record<string, unknown>)['$screen_name']).toBe('CheckoutScreen');
});

it('storage that cannot be read is not empty storage: a launch in the background waits for the front, and what is stored stays', async () => {
  disk.set('tsl_did', '0b0f6a43-1c57-4a58-9d2f-6f0f6f1d2c11');
  let locked = true;
  const guarded = { ...storage, getItem: async (k: string) => (locked ? Promise.reject(new Error('device is locked')) : storage.getItem(k)) };
  rn.AppState.currentState = 'background';
  const ingest = new Ingest();
  const c = init({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport, storage: guarded });
  sdk.track('woken by a push');
  await new Promise((r) => setTimeout(r, 30));
  expect(c.waiting).toHaveLength(1);
  expect(ingest.requests.filter((r) => r.path !== '/v1/config')).toEqual([]);
  locked = false;
  rn.AppState.currentState = 'active';
  rn.AppState.change!('active');
  await c.loaded;
  await sdk.flush();
  expect(ingest.wire.find((w) => w.value['name'] === 'woken by a push')!.value['device_id']).toBe('0b0f6a43-1c57-4a58-9d2f-6f0f6f1d2c11');
  expect(disk.get('tsl_did')).toBe('0b0f6a43-1c57-4a58-9d2f-6f0f6f1d2c11');
});

it('storage that stays unreadable at the front means memory for this launch, said once, with nothing stored replaced', async () => {
  disk.set('tsl_did', '0b0f6a43-1c57-4a58-9d2f-6f0f6f1d2c11');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const broken = { ...storage, getItem: async () => Promise.reject(new Error('corrupt')) };
  const ingest = new Ingest();
  const c = init({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport, storage: broken });
  sdk.track('opened');
  await c.loaded;
  await sdk.flush();
  await c.save();
  expect(warn.mock.calls.flat().join(' ')).toContain('storage could not be read');
  warn.mockRestore();
  expect(ingest.wire.find((w) => w.value['name'] === 'opened')!.value['device_id']).not.toBe('0b0f6a43-1c57-4a58-9d2f-6f0f6f1d2c11');
  expect([...disk]).toEqual([['tsl_did', '0b0f6a43-1c57-4a58-9d2f-6f0f6f1d2c11']]);
});

it('context is read again when the app comes back or the screen changes, and carries the time zone, version and build apart', async () => {
  const g = globalThis as { expo?: unknown };
  g.expo = { modules: { ExpoApplication: { nativeApplicationVersion: '1.4.0', nativeBuildVersion: '57' } } };
  const ingest = new Ingest();
  const c = init({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: ingest.transport, persistence: 'memory' });
  await c.loaded;
  sdk.track('portrait');
  rn.Dimensions.size = { width: 844, height: 390 };
  rn.AppState.change!('background');
  rn.AppState.change!('active');
  sdk.track('landscape');
  await sdk.flush();
  const context = (name: string) => ingest.wire.find((w) => w.value['name'] === name)!.value['context'] as Record<string, unknown>;
  expect(context('portrait')).toMatchObject({ $screen_width: 390, $timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, $app_version: '1.4.0', $app_build: '57' });
  expect(context('landscape')).toMatchObject({ $screen_width: 844, $screen_height: 390 });
});

it('a fatal crash is written as one small segment before React Native hears of it, however much is queued', async () => {
  const eu = errorUtils();
  const forwarded: unknown[] = [];
  eu.set((e) => forwarded.push(e));
  const writes: [string, number][] = [];
  const watched = { ...storage, setItem: async (k: string, v: string) => (writes.push([k, v.length]), storage.setItem(k, v)) };
  const c = sdk.start({ key: 'tsl_pk_t', host: 'https://ingest.test', transport: offline, flushAt: 1e6, maxQueueSize: 5000 }, watched, {}, [sdk.errors()]);
  await c.loaded;
  for (let i = 0; i < 900; i++) sdk.track('filler', { pad: 'x'.repeat(200), more: 'y'.repeat(200), again: 'z'.repeat(200), last: 'w'.repeat(200), i });
  await c.save();
  writes.length = 0;
  const boom = new Error('fatal');
  eu.fire(boom, true);
  for (let i = 0; i < 300 && !forwarded.length; i++) await new Promise((r) => setTimeout(r, 10));
  expect(forwarded).toEqual([boom]);
  const segment = writes.filter(([k]) => k.startsWith('tsl_q.'));
  expect(segment).toHaveLength(1);
  expect(segment[0]![1]).toBeLessThan(16_384);
  expect(disk.get(segment[0]![0])).toContain('level\\":\\"fatal');
});
