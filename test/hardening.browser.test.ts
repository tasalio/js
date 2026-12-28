import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { nativeFetch } from '../packages/core/src/patch';
import * as sdk from '../packages/browser/src/index';
import { clicks } from '../packages/browser/src/integrations';
import { replay } from '../packages/browser/src/replay';
import { apply } from '../packages/core/src/config';
import { reactRouter } from '../packages/browser/src/react';
import { tasalio as tasalioVue } from '../packages/browser/src/vue';
import { Ingest, type Props } from './runner';

const wipe = () => {
  localStorage.clear();
  sessionStorage.clear();
  for (const c of document.cookie.split(';')) {
    const name = c.split('=')[0]!.trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  }
  delete (globalThis as { __tasalio__?: unknown }).__tasalio__;
};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const start = (extra: Props = {}, ingest = new Ingest()) => {
  const c = sdk.createClient({ key: 'tsl_pk_test', host: 'https://ingest.test', transport: ingest.transport, filterBots: false, ...extra } as sdk.BrowserOptions);
  return { c, ingest };
};
/** What another tab's write to shared storage fires here. */
const stored = (key: string) => dispatchEvent(new StorageEvent('storage', { key }));
/** Someone is at the page: replay sends no first segment before that. */
const touch = () => document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
const events = (ingest: Ingest, name: string) => ingest.wire.filter((w) => w.value['name'] === name).map((w) => w.value);

beforeEach(wipe);
afterEach(async () => {
  await sdk.getClient()?.close(0);
  wipe();
});

it('a logout in another tab applies here: no old user with the new device', async () => {
  const { ingest } = start();
  sdk.identify('u1');
  sdk.track('before');
  // What reset() in another tab leaves in the shared storage.
  localStorage.removeItem('tsl_uid');
  const other = crypto.randomUUID();
  document.cookie = `tsl_did=${other}; Path=/`;
  localStorage.setItem('tsl_did', other);
  stored('tsl_did');
  sdk.track('after');
  await sdk.flush();
  expect(events(ingest, 'before')[0]).toMatchObject({ user_id: 'u1' });
  const after = events(ingest, 'after')[0]!;
  expect(after['user_id']).toBeUndefined();
  expect(after['device_id']).toBe(other);
});

it('an opt-out in another tab applies here: cookieless, and no new device is minted', async () => {
  const { ingest } = start();
  sdk.track('before');
  for (const k of ['tsl_did', 'tsl_ses']) (document.cookie = `${k}=; Max-Age=0; Path=/`), localStorage.removeItem(k);
  document.cookie = 'tsl_consent=0; Path=/';
  stored('tsl_did');
  sdk.track('after');
  await sdk.flush();
  expect(events(ingest, 'after')[0]!['device_id']).toBeUndefined();
  expect(document.cookie).not.toContain('tsl_did=');
});

it('registered properties follow another tab', async () => {
  const { c } = start();
  sdk.register({ plan: 'pro' });
  localStorage.setItem('tsl_props', JSON.stringify({ plan: 'team' }));
  dispatchEvent(new StorageEvent('storage', { key: 'tsl_props' }));
  expect(c.page.props).toEqual({ plan: 'team' });
});

it('page exit sends by keepalive, and a beacon after it gets only what is left of the 48 KiB', async () => {
  const beacons: number[] = [];
  const spy = vi.spyOn(navigator, 'sendBeacon').mockImplementation((_url, body) => (beacons.push((body as Blob).size), true));
  try {
    const { c } = start({ transport: undefined, flushIntervalMs: 60_000 });
    const seen: { path: string; init: RequestInit }[] = [];
    c.fetch = (url: string, init?: RequestInit) => (seen.push({ path: new URL(url).pathname, init: init! }), new Promise<Response>(() => undefined));
    for (let i = 0; i < 3; i++) sdk.track('exit', { i });
    sdk.captureException(new Error('exit'));
    c.hide();
    expect(seen.map((r) => [r.path, r.init.keepalive])).toEqual([
      ['/v1/errors', true],
      ['/v1/batch', true],
    ]);
    expect(beacons).toEqual([]);
    const left = 49_152 - seen.reduce((n, r) => n + String(r.init.body).length, 0);
    expect(c.beacon('/v1/replay', new Blob(['x'.repeat(left + 1)]))).toBe(false);
    expect(c.beacon('/v1/replay', new Blob(['x'.repeat(1024)]))).toBe(true);
    expect(c.beacon('/v1/replay', new Blob(['x'.repeat(left - 1024)]))).toBe(false);
    expect(beacons).toEqual([1024]);
    expect(c.d!.size).toBe(4);
  } finally {
    spy.mockRestore();
  }
});

it('page exit sends at most 48 KiB, errors first, as simple keepalive requests, and keeps the rest until it is accepted', async () => {
  const seen: { url: URL; init: RequestInit }[] = [];
  const ingest = new Ingest();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const transport = async (url: string, init: RequestInit) => (init.method === 'POST' && seen.push({ url: new URL(url), init }), await held, ingest.transport(url, init));
  const { c } = start({ transport, flushIntervalMs: 60_000 });
  for (let i = 0; i < 60; i++) sdk.captureException(new Error(`exit ${i} ${'x'.repeat(2000)}`));
  for (let i = 0; i < 100; i++) sdk.track('exit', { i, pad: 'y'.repeat(500) });
  c.hide();
  expect(seen[0]!.url.pathname).toBe('/v1/errors');
  expect(seen.reduce((n, r) => n + String(r.init.body).length, 0)).toBeLessThanOrEqual(49_152);
  expect(seen.every((r) => r.init.redirect === 'manual' && r.init.keepalive === true && r.url.searchParams.get('_k') === 'tsl_pk_test' && [...new Headers(r.init.headers).keys()].join() === 'content-type')).toBe(true);
  expect(c.d!.size).toBe(160);
  release();
  for (let i = 0; i < 20 && c.d!.size; i++) await sdk.flush();
  expect(c.d!.size).toBe(0);
  expect(ingest.wire.filter((w) => w.endpoint === '/v1/errors')).toHaveLength(60);
  expect(events(ingest, 'exit')).toHaveLength(100);
});

it('page exit honours a hold', async () => {
  const ingest = new Ingest([{ endpoint: '/v1/batch', status: 429, headers: { 'retry-after': '600' } }]);
  const { c } = start({}, ingest);
  sdk.track('a');
  await sdk.flush();
  sdk.track('b');
  c.hide();
  await tick(10);
  expect(ingest.requests.filter((r) => r.path === '/v1/batch')).toHaveLength(1);
});

it('coming back online keeps a hold the server asked for', async () => {
  const ingest = new Ingest([{ endpoint: '/v1/batch', status: 429, headers: { 'retry-after': '600' } }]);
  const { c } = start({}, ingest);
  sdk.track('a');
  await sdk.flush();
  dispatchEvent(new Event('online'));
  await tick(10);
  expect(c.d!.isHeld(['event'])).toBe(true);
  expect(ingest.requests.filter((r) => r.path === '/v1/batch')).toHaveLength(1);
});

it('a duplicated tab takes its own id and queue slot', () => {
  sessionStorage.setItem('tsl_tab', 'aaaaaaaa');
  sessionStorage.setItem('tsl_tab_open', '1');
  const { c } = start();
  expect(c.tab).not.toBe('aaaaaaaa');
  expect(c.qkey).toMatch(new RegExp(`^tsl_q_[a-z0-9]+_${c.tab}$`));
});

it('a reload keeps the tab id', () => {
  sessionStorage.setItem('tsl_tab', 'bbbbbbbb');
  expect(start().c.tab).toBe('bbbbbbbb');
});

it('sends past a fetch wrapper that the page or an ad blocker installed', async () => {
  const original = window.fetch;
  let wrapped = 0;
  window.fetch = function (...a: Parameters<typeof fetch>) {
    wrapped++;
    return original.apply(this, a);
  };
  try {
    const f = nativeFetch();
    const res = await f(location.href);
    expect(res.status).toBe(200);
    expect(wrapped).toBe(0);
  } finally {
    window.fetch = original;
  }
});

it('the console wrapper is never unwrapped, so a later wrapper keeps working', async () => {
  const { c } = start();
  c.use(sdk.breadcrumbs());
  const ours = console.log;
  let theirs = 0;
  console.log = (...a: unknown[]) => (theirs++, ours(...a));
  await sdk.close(0);
  console.log('after close');
  expect(theirs).toBe(1);
  expect(typeof console.log).toBe('function');
});

it('console breadcrumbs stay small for a huge object', () => {
  const { c } = start();
  c.use(sdk.breadcrumbs());
  const big = { list: Array.from({ length: 50_000 }, (_, i) => ({ i, password: 'p' })) };
  console.debug('state', big);
  const crumb = c.page.crumbs.at(-1)!;
  expect(crumb.message!.length).toBeLessThanOrEqual(2048);
  expect(crumb.message).not.toContain('"p"');
});

it('request and navigation breadcrumbs lose userinfo, query and ids', async () => {
  const { c } = start({ defaultIntegrations: false });
  c.use(sdk.breadcrumbs());
  const back = location.pathname;
  await fetch(`${location.origin}/orders/48213/pay?token=abc#top`).catch(() => {});
  history.pushState(null, '', '/u/dana@example.com/profile');
  history.pushState(null, '', back);
  expect(c.page.crumbs.find((b) => b.category === 'fetch')!.data!['url']).toBe(`${location.origin}/orders/*/pay`);
  expect(c.page.crumbs.find((b) => b.category === 'navigation')!.data!['to']).toBe('/u/*/profile');
});

describe('clicks (spec section 8)', () => {
  const make = (html: string) => {
    const box = document.createElement('div');
    box.innerHTML = html;
    document.body.append(box);
    return box.firstElementChild as HTMLElement;
  };
  const click = (el: Element, init: MouseEventInit = {}) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, cancelable: true, detail: 1, ...init }));
  /** The app handles it, so the test page stays where it is. */
  const held = (el: HTMLElement) => (el.addEventListener('click', (e) => e.preventDefault()), el.addEventListener('submit', (e) => e.preventDefault()), el);
  const shadowButton = (label: string) => {
    const root = make('<div></div>').attachShadow({ mode: 'open' });
    root.innerHTML = `<button>${label}</button>`;
    return root.firstElementChild as HTMLElement;
  };
  const texts = (ingest: Ingest, name: string) => events(ingest, name).map((e) => (e['payload'] as Props)['$text']);
  const clock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance', 'requestAnimationFrame'] });
  afterEach(() => void vi.useRealTimers());

  it('a dead click waits 2.5 seconds, and is none for a new tab, a download, a keyboard or modifier click, a link that leaves, a form submit or a no-capture element', async () => {
    const { c, ingest } = start({ defaultIntegrations: false });
    // A click's text is left out until the project's settings are read.
    await c.ready;
    c.use(sdk.clicks());
    clock();
    // Built before the first click: adding an element is a change to the page.
    const quiet = [
      held(make('<a href="https://example.com/x" target="_blank">new tab</a>')),
      held(make('<a href="/file.pdf" download>file</a>')),
      held(make('<a href="https://elsewhere.example/x">another origin</a>')),
      held(make('<a href="mailto:dana@example.com">mail</a>')),
      held(make('<form><button>submit</button></form>')).firstElementChild!,
      make('<div class="tsl-no-capture"><button>not captured</button></div>').firstElementChild!,
    ];
    const [keyboard, modifier, dead, shadowed] = [make('<button>keyboard</button>'), make('<button>modifier</button>'), make('<button>dead</button>'), shadowButton('dead in a shadow root')];
    await vi.advanceTimersByTimeAsync(10);
    quiet.forEach((el) => click(el));
    click(keyboard, { detail: 0 });
    click(modifier, { metaKey: true });
    click(dead);
    click(shadowed);
    await vi.advanceTimersByTimeAsync(2000);
    expect(c.d!.size).toBe(0);
    await vi.advanceTimersByTimeAsync(600);
    await sdk.flush();
    expect(texts(ingest, '$deadclick')).toEqual(['dead', 'dead in a shadow root']);
  });

  it('a click is not dead when the page changes late in the window, inside a shadow root, or loses focus', async () => {
    const { c, ingest } = start({ defaultIntegrations: false });
    c.use(sdk.clicks());
    clock();
    const late = make('<button>late</button>');
    click(late);
    await vi.advanceTimersByTimeAsync(2000);
    late.setAttribute('aria-busy', 'true');
    await vi.advanceTimersByTimeAsync(600);
    const inner = shadowButton('shadow');
    click(inner);
    inner.textContent = 'changed';
    await vi.advanceTimersByTimeAsync(2600);
    click(make('<button>blurred</button>'));
    await vi.advanceTimersByTimeAsync(100);
    dispatchEvent(new Event('blur'));
    await vi.advanceTimersByTimeAsync(2600);
    await sdk.flush();
    expect(texts(ingest, '$deadclick')).toEqual([]);
  });

  it('a rage click is three real clicks in one place: no keyboard clicks, steppers or selected text; its text is masked like replay, filtered, and blank for a card number', async () => {
    const { c, ingest } = start({ defaultIntegrations: false });
    c.use(sdk.clicks());
    clock();
    const thrice = (el: Element, init: MouseEventInit = {}) => {
      for (let i = 0; i < 3; i++) click(el, { clientX: 10, clientY: 10, ...init });
    };
    thrice(make('<span>angry</span>'));
    thrice(make('<span>held enter</span>'), { detail: 0 });
    thrice(make('<input type="number">'));
    thrice(make('<span role="button" aria-label="Next page">›</span>'));
    thrice(make('<div class="tsl-no-capture"><span>not captured</span></div>').firstElementChild!);
    thrice(make('<span class="tsl-mask">Dana Scully</span>'));
    thrice(make('<span>4242 4242 4242 4242</span>'));
    thrice(make('<span>pay xyz_sk_4eC39HqLyjWDarjtT1zdp7dc</span>'));
    await vi.advanceTimersByTimeAsync(50);
    const selected = make('<p>select me</p>');
    getSelection()!.selectAllChildren(selected);
    thrice(selected);
    await vi.advanceTimersByTimeAsync(50);
    getSelection()!.removeAllRanges();
    await sdk.flush();
    expect(texts(ingest, '$rageclick')).toEqual(['angry', '', '', 'pay [Filtered]']);
  });

  it('scrolling reads the page after the paint, once, and the depth reaches the engagement event', async () => {
    const { c, ingest } = start({ defaultIntegrations: false, integrations: [sdk.pageviews()] });
    await tick(20);
    const tall = make('<div style="height: 5000px"></div>');
    const read = vi.spyOn(document.documentElement, 'scrollHeight', 'get');
    scrollTo(0, 1500);
    for (let i = 0; i < 20; i++) dispatchEvent(new Event('scroll'));
    expect(read).not.toHaveBeenCalled();
    // The next frame, then a task queued after the SDK's own: a busy engine paints later than any fixed wait.
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    expect(read).toHaveBeenCalledTimes(1);
    c.emit('hide');
    await sdk.flush();
    tall.remove();
    expect((events(ingest, '$engagement')[0]!['payload'] as Props)['$scroll_depth']).toBeGreaterThan(20);
  });
});

it('a hash router sends a page view per route', async () => {
  const { ingest } = start({ defaultIntegrations: false, integrations: [sdk.pageviews()] });
  await tick();
  history.pushState(null, '', '#section');
  history.pushState(null, '', '#/users/42');
  await sdk.flush();
  const urls = events(ingest, '$pageview').map((e) => (e['context'] as Props)['$current_url']);
  expect(urls).toEqual([location.origin + location.pathname, location.origin + location.pathname + '#/users/42']);
  history.pushState(null, '', location.pathname);
});

it('a runaway loop is cut at 100 events and counted', async () => {
  const { ingest } = start();
  for (let i = 0; i < 150; i++) sdk.track('loop');
  await sdk.flush();
  await sdk.flush();
  expect(events(ingest, 'loop')).toHaveLength(100);
  expect(ingest.reports).toContainEqual({ reason: 'ratelimit', category: 'event', quantity: 50 });
});

it('replay never records hidden or file input values, nor what a mask covers', async () => {
  document.body.innerHTML = '<input type="hidden" value="csrf-SECRET1"><input type="file"><input type="password" value="SECRET2"><p class="tsl-mask">SECRET3</p>';
  const bodies: Uint8Array[] = [];
  const ingest = new Ingest();
  const transport = async (url: string, init: RequestInit) => {
    if (url.includes('/v1/replay')) bodies.push(new Uint8Array(await (init.body as Blob).arrayBuffer()));
    return ingest.transport(url, init);
  };
  start({ transport, integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
  await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
  (document.querySelector('input[type=password]') as HTMLInputElement).value = 'SECRET4';
  document.querySelector('input[type=password]')!.dispatchEvent(new Event('input', { bubbles: true }));
  await tick(50);
  await sdk.flush();
  expect(bodies.length).toBeGreaterThan(0);
  const text = (
    await Promise.all(
      bodies.map(async (b) => {
        const nl = b.indexOf(10);
        return new Response(new Blob([b.subarray(nl + 1)]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
      }),
    )
  ).join('\n');
  expect(text).toContain('"type":2');
  expect(text).not.toMatch(/SECRET/);
  document.body.innerHTML = '';
});

it('replay masks the words in attributes where it masks text, and links keep only their origin', async () => {
  document.body.innerHTML =
    '<nav aria-label="SECRET1" title="SECRET2" data-owner="SECRET3"><a href="/acme/SECRET4?q=SECRET5">x</a><img alt="SECRET6" src="https://cdn.test/SECRET7.png"></nav>' +
    '<form action="/SECRET8"><input placeholder="SECRET9"></form>' +
    '<section class="tsl-unmask"><button title="Pricing" aria-label="Start free" data-plan="team"><a href="/pricing">Pricing</a></button></section>';
  const bodies: Uint8Array[] = [];
  const ingest = new Ingest();
  const transport = async (url: string, init: RequestInit) => {
    if (url.includes('/v1/replay')) bodies.push(new Uint8Array(await (init.body as Blob).arrayBuffer()));
    return ingest.transport(url, init);
  };
  start({ transport, integrations: [replay({ sampleRate: 1, minimumDurationMs: 0, maskAllText: true })] });
  await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
  touch();
  document.querySelector('nav')!.setAttribute('aria-label', 'SECRET10');
  document.body.insertAdjacentHTML('beforeend', '<p title="SECRET11"><a href="https://other.test/SECRET12">y</a></p>');
  await tick(50);
  await sdk.flush();
  const text = (
    await Promise.all(
      bodies.map(async (b) => {
        const nl = b.indexOf(10);
        return new Response(new Blob([b.subarray(nl + 1)]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
      }),
    )
  ).join('\n');
  expect(text).toContain('"type":2');
  expect(text).not.toMatch(/SECRET/);
  expect(text).toContain(`"href":"${location.origin}/*"`);
  expect(text).toContain('"href":"https://other.test/*"');
  expect(text).toContain('"aria-label":"*******"');
  for (const clear of ['"title":"Pricing"', '"aria-label":"Start free"', '"data-plan":"team"', `"href":"${location.origin}/pricing"`]) expect(text).toContain(clear);
  document.body.innerHTML = '';
});

it('without the project\'s settings nothing is recorded and click text is masked: what they hide is not known', async () => {
  document.body.innerHTML = '<button class="save">Dana Okafor</button><button class="tsl-unmask">Pricing</button>';
  const { c, ingest } = start({ integrations: [clicks(), replay({ sampleRate: 1, minimumDurationMs: 0 })] }, new Ingest([], { status: 500 }));
  await c.ready;
  await tick(300);
  for (const el of document.querySelectorAll('button')) for (let i = 0; i < 4; i++) await userEvent.click(el);
  await tick(300);
  await sdk.flush();
  const text = events(ingest, '$rageclick').map((e) => (e['payload'] as Props)['$text']);
  expect({ text, recorded: ingest.requests.filter((r) => r.path === '/v1/replay').length }).toEqual({ text: ['', 'Pricing'], recorded: 0 });
  document.body.innerHTML = '';
});

it('replay does not start when a selector is not valid CSS, and says so', async () => {
  const warned: string[] = [];
  start({ logger: { warn: (m: string) => warned.push(m) }, integrations: [replay({ sampleRate: 1, blockSelector: '#ok, ][' })] });
  await vi.waitFor(() => expect(warned.join()).toMatch(/selector "#ok, \]\[" is not valid/));
  expect(sdk.getReplayId()).toBeUndefined();
});

it('a failing ingest never reaches the page: down, slow, 500, 429, 413, reset, garbage', async () => {
  const faults: Record<string, () => Promise<Response>> = {
    down: () => Promise.reject(new TypeError('Failed to fetch')),
    slow: () => new Promise<Response>((r) => setTimeout(() => r(new Response('{}', { status: 202 })), 10_000)),
    500: async () => new Response('oops', { status: 500 }),
    429: async () => new Response('', { status: 429, headers: { 'retry-after': 'soon' } }),
    413: async () => new Response('', { status: 413 }),
    reset: async () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError('network reset')) }), { status: 202 }),
    garbage: async () => new Response('\u0000{not json', { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  const unhandled: unknown[] = [];
  const catcher = (e: PromiseRejectionEvent) => unhandled.push(e.reason);
  addEventListener('unhandledrejection', catcher);
  try {
    for (const [name, fault] of Object.entries(faults)) {
      const { c } = start({ transport: fault, flushIntervalMs: 50 });
      const t = performance.now();
      for (let i = 0; i < 50; i++) {
        sdk.track('fault', { i });
        sdk.captureException(new Error(`${name} ${i}`));
      }
      expect(performance.now() - t, name).toBeLessThan(250);
      await Promise.race([sdk.flush(), tick(200)]);
      c.hide();
      await tick(100);
      await sdk.close(0);
      wipe();
    }
    expect(unhandled).toEqual([]);
  } finally {
    removeEventListener('unhandledrejection', catcher);
  }
});

it('replay records a resumed session once it is sampled, as on moving from an unsampled page to a sampled one', async () => {
  document.body.innerHTML = '<p>page</p>';
  const replays = (ingest: Ingest) => ingest.requests.filter((r) => r.path === '/v1/replay');
  const first = start({ integrations: [replay({ sampleRate: 0, onErrorSampleRate: 1, minimumDurationMs: 0 })] });
  await vi.waitFor(() => expect(sessionStorage.getItem('tsl_replay')).toBeTruthy());
  expect(sdk.getReplayId()).toBeUndefined();
  await sdk.flush();
  expect(replays(first.ingest)).toHaveLength(0);
  dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
  await first.c.close(0);
  delete (globalThis as { __tasalio__?: unknown }).__tasalio__;
  expect(JSON.parse(sessionStorage.getItem('tsl_replay')!).m).toBe('buffer');

  const second = start({ integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
  await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
  await sdk.flush();
  expect(replays(second.ingest).length).toBeGreaterThan(0);
  document.body.innerHTML = '';
});

it('optOut drops queued records that carry identity, a pending retry included, and counts them', async () => {
  const ingest = new Ingest();
  let up = false;
  start({ transport: (url: string, init: RequestInit) => (up ? ingest.transport(url, init) : Promise.reject(new TypeError('Failed to fetch'))) });
  sdk.identify('u1');
  sdk.track('before');
  await sdk.flush();
  sdk.optOut();
  up = true;
  dispatchEvent(new Event('online'));
  sdk.track('after');
  await sdk.flush();
  expect(ingest.wire.filter((w) => w.value['user_id'] || w.value['device_id'] || w.value['session_id'])).toEqual([]);
  expect(events(ingest, 'before')).toHaveLength(0);
  expect(events(ingest, 'after')).toHaveLength(1);
  expect(ingest.reports).toEqual(expect.arrayContaining([{ reason: 'consent', category: 'event', quantity: 1 }, { reason: 'consent', category: 'identify', quantity: 1 }]));
});

it('context strings are cut to 255 UTF-8 bytes, never inside a character or a %XX escape', async () => {
  const back = location.pathname + location.search;
  const pad = (253 - location.origin.length) % 6;
  history.replaceState(null, '', `/${'a'.repeat(pad)}${'é'.repeat(100)}?utm_source=${encodeURIComponent('😀'.repeat(100))}`);
  try {
    const { ingest } = start();
    sdk.track('long');
    await sdk.flush();
    const context = events(ingest, 'long')[0]!['context'] as Record<string, string>;
    const size = (s: string) => new TextEncoder().encode(s).length;
    expect(size(context['$current_url']!)).toBe(254);
    expect(context['$current_url']).toMatch(/%A9$/i);
    expect(size(context['utm_source']!)).toBe(252);
    expect(context['utm_source']!.isWellFormed()).toBe(true);
  } finally {
    history.replaceState(null, '', back);
  }
});

it("a page adopts only its own project's persisted queue, never another project's on the same origin", async () => {
  const record = (name: string) => JSON.stringify({ name, event_id: crypto.randomUUID(), timestamp: new Date().toISOString(), payload: {}, context: {} });
  const theirs = JSON.stringify({ t: Date.now() - 120_000, q: [['event', record('theirs')]] });
  localStorage.setItem('tsl_q_zzzzzzzz_aaaaaaaa', theirs);
  localStorage.setItem('tsl_q_bbbbbbbb', theirs);
  const first = start({ transport: () => new Promise<Response>(() => {}) });
  sdk.track('mine');
  dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
  await first.c.close(0);
  delete (globalThis as { __tasalio__?: unknown }).__tasalio__;

  const { ingest } = start();
  await sdk.flush();
  expect(ingest.wire.map((w) => w.value['name'])).toEqual(['mine']);
  expect([localStorage.getItem('tsl_q_zzzzzzzz_aaaaaaaa'), localStorage.getItem('tsl_q_bbbbbbbb')]).toEqual([theirs, theirs]);
});

it("replay rethrows what the page's own calls to the natives it patches throw", async () => {
  const style = document.createElement('style');
  document.head.append(style);
  start({ integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
  await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
  await tick(50);
  const sheet = style.sheet!;
  try {
    expect(() => (sheet.insertRule as (...a: unknown[]) => number)()).toThrow(TypeError);
    expect(() => sheet.insertRule('}', 0)).toThrow(DOMException);
    expect(() => (CSSStyleSheet.prototype.deleteRule as (i: number) => void).call({}, 0)).toThrow(TypeError);
    expect(sheet.insertRule('p { color: red }', 0)).toBe(0);
  } finally {
    style.remove();
  }
});

const segments = (ingest: Ingest) => ingest.wire.filter((w) => w.endpoint === '/v1/replay').map((w) => w.value);

it('replay goes on after reset(): the tail under the old ids, then a new replay from its first segment', async () => {
  document.body.innerHTML = '<p>page</p>';
  const { c, ingest } = start({ integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
  sdk.identify('u1');
  await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
  const first = sdk.getReplayId();
  const old = c.actor();
  await tick(50);
  touch();
  document.body.append('tail');
  await tick(50);
  sdk.reset();
  await vi.waitFor(() => expect(sdk.getReplayId()).toSatisfy((id) => !!id && id !== first));
  await tick(50);
  touch();
  await sdk.flush();
  const before = segments(ingest).filter((s) => s['replay_id'] === first);
  expect(before.length).toBeGreaterThan(0);
  for (const s of before) expect(s).toMatchObject({ user_id: 'u1', device_id: old.device_id, session_id: old.session_id });
  const after = segments(ingest).filter((s) => s['replay_id'] === sdk.getReplayId());
  expect(after[0]).toMatchObject({ seq: 0 });
  expect([after[0]!['user_id'], after[0]!['device_id'] === old.device_id, after[0]!['session_id'] === old.session_id]).toEqual([undefined, false, false]);
  document.body.innerHTML = '';
});

it('replay goes on when the session rotates: the tail under the old session, then a new replay', async () => {
  document.body.innerHTML = '<p>page</p>';
  const { c, ingest } = start({ integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
  await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
  const first = sdk.getReplayId();
  const old = c.actor().session_id;
  await tick(50);
  touch();
  document.body.append('tail');
  await tick(50);
  // What another tab leaves when it starts the next session.
  const next = crypto.randomUUID();
  const t = Date.now();
  document.cookie = `tsl_ses=${next}.${t}.${t}; Path=/`;
  localStorage.setItem('tsl_ses', `${next}.${t}.${t}`);
  stored('tsl_ses');
  sdk.track('after');
  await vi.waitFor(() => expect(sdk.getReplayId()).toSatisfy((id) => !!id && id !== first));
  await tick(50);
  touch();
  await sdk.flush();
  expect(segments(ingest).filter((s) => s['replay_id'] === first).every((s) => s['session_id'] === old)).toBe(true);
  expect(segments(ingest).filter((s) => s['replay_id'] === first).length).toBeGreaterThan(0);
  expect(segments(ingest).find((s) => s['replay_id'] === sdk.getReplayId())).toMatchObject({ seq: 0, session_id: next });
  document.body.innerHTML = '';
});

it('replay holds segments while offline and sends them once back online', async () => {
  document.body.innerHTML = '<p>page</p>';
  const ingest = new Ingest();
  const onLine = vi.spyOn(Navigator.prototype, 'onLine', 'get').mockReturnValue(false);
  const transport = (url: string, init: RequestInit) => (url.includes('/v1/replay') && !navigator.onLine ? Promise.reject(new TypeError('Failed to fetch')) : ingest.transport(url, init));
  try {
    start({ transport, integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
    await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
    await tick(50);
    touch();
    await sdk.flush();
    expect(segments(ingest)).toHaveLength(0);
  } finally {
    onLine.mockRestore();
  }
  dispatchEvent(new Event('online'));
  await vi.waitFor(() => expect(segments(ingest).map((s) => s['seq'])).toEqual([0]));
  document.body.innerHTML = '';
});

it('a second recorder on the page warns and records nothing; it may start once the first has stopped', async () => {
  const replays = (ingest: Ingest) => ingest.requests.filter((r) => r.path === '/v1/replay');
  const first = start({ integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
  await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const other = new Ingest();
  const second = new sdk.BrowserClient({ key: 'tsl_pk_other', host: 'https://ingest.test', transport: other.transport, filterBots: false, defaultIntegrations: false, integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
  await vi.waitFor(() => expect(warn.mock.calls.flat().join(' ')).toContain('another session recorder'));
  touch();
  await Promise.all([first.c.flush(), second.flush()]);
  expect(warn.mock.calls.flat().join(' ')).toContain('another session recorder');
  expect(replays(first.ingest).length).toBeGreaterThan(0);
  expect(replays(other)).toHaveLength(0);
  await second.close(0);
  await first.c.close(0);
  const third = new sdk.BrowserClient({ key: 'tsl_pk_other', host: 'https://ingest.test', transport: other.transport, filterBots: false, defaultIntegrations: false, integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
  await vi.waitFor(() => expect(third.replayId).toBeTruthy());
  touch();
  await third.flush();
  await third.close(0);
  warn.mockRestore();
  expect(replays(other).length).toBeGreaterThan(0);
});

it('someone who touched the first page of a recording is still there on the next: segment 0 goes without a second touch', async () => {
  const replays = (ingest: Ingest) => ingest.requests.filter((r) => r.path === '/v1/replay');
  const first = start({ integrations: [replay({ sampleRate: 1, minimumDurationMs: 400 })] });
  await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
  touch();
  await tick(30);
  dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
  await first.c.close(0);
  delete (globalThis as { __tasalio__?: unknown }).__tasalio__;
  expect(replays(first.ingest)).toHaveLength(0);

  const second = start({ integrations: [replay({ sampleRate: 1, minimumDurationMs: 400 })] });
  await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
  await vi.waitFor(async () => {
    await sdk.flush();
    expect(replays(second.ingest).length).toBeGreaterThan(0);
  });
  document.body.innerHTML = '';
});

describe('what capture costs the page (spec section 27)', () => {
  /** Every read and write of a cookie, localStorage and sessionStorage while `fn` runs. */
  const storage = async (fn: () => unknown) => {
    const calls: string[] = [];
    const cookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
    Object.defineProperty(document, 'cookie', { configurable: true, get: () => (calls.push('read cookie'), cookie.get!.call(document)), set: (v: string) => (calls.push(`write cookie ${v.split('=')[0]}`), cookie.set!.call(document, v)) });
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      calls.push(`read ${k}`);
      return original.get.call(this, k);
    });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      calls.push(`write ${k} ${v.length}`);
      original.set.call(this, k, v);
    });
    try {
      await fn();
    } finally {
      get.mockRestore();
      set.mockRestore();
      delete (document as { cookie?: string }).cookie;
    }
    return calls;
  };
  const original = { get: Storage.prototype.getItem, set: Storage.prototype.setItem };

  it('a capture call reads no storage and writes none: identity lives in memory', async () => {
    start();
    sdk.identify('u1');
    await tick(1200);
    const calls = await storage(() => {
      for (let i = 0; i < 50; i++) sdk.track('tapped', { i });
      sdk.captureException(new Error('while tapping'));
      sdk.addBreadcrumb({ message: 'crumb' });
    });
    expect(calls).toEqual([]);
  });

  it('starting reads the cookies once and writes no probe', async () => {
    const calls = await storage(() => void start());
    expect(calls.filter((c) => c.includes('cookie'))).toEqual(['read cookie']);
  });

  it('saving the queue writes only the records that are new, never the queue again', async () => {
    start({ flushIntervalMs: 3_600_000, flushAt: 1000, transport: async () => Promise.reject(new TypeError('offline')) });
    for (let i = 0; i < 40; i++) sdk.track('before', { pad: 'x'.repeat(200) });
    await tick(1300);
    const calls = await storage(async () => {
      sdk.track('one more');
      await tick(1300);
    });
    const queue = calls.filter((c) => c.startsWith('write tsl_q_'));
    expect(queue).toHaveLength(1);
    expect(Number(queue[0]!.split(' ')[2])).toBeLessThan(1024);
    expect(calls.filter((c) => c.startsWith('read tsl_q_'))).toEqual([]);
  });
});

it('someone who clicked on a page left before the recorder loaded is there on the next: segment 0 goes without a second click', async () => {
  const activation = vi.spyOn(Navigator.prototype, 'userActivation', 'get');
  try {
    activation.mockReturnValue({ hasBeenActive: true, isActive: false });
    const ingest = new Ingest();
    let answer!: () => void;
    const config = new Promise<void>((r) => (answer = r));
    const transport = async (url: string, init: RequestInit) => (url.includes('/v1/config') && (await config), ingest.transport(url, init));
    const first = start({ transport, integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    await first.c.close(0);
    answer();
    delete (globalThis as { __tasalio__?: unknown }).__tasalio__;

    // The next page is a new document, which nobody has clicked in yet.
    activation.mockReturnValue({ hasBeenActive: false, isActive: false });
    const second = start({ integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
    await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
    await sdk.flush();
    expect(segments(second.ingest).map((s) => s['seq'])).toEqual([0]);
  } finally {
    activation.mockRestore();
  }
});

it('session replay: a segment still compressing at page hide is parked, and the next page of the session sends it', async () => {
  document.body.innerHTML = '<p>parked page</p>';
  const activation = vi.spyOn(Navigator.prototype, 'userActivation', 'get').mockReturnValue({ hasBeenActive: true, isActive: false });
  try {
    const first = start({ integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
    await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
    const id = sdk.getReplayId();
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    expect(sessionStorage.getItem('tsl_replay_buffer')).toContain('parked page');
    await tick(100);
    await first.c.close(0);
    expect(segments(first.ingest)).toEqual([]);
    delete (globalThis as { __tasalio__?: unknown }).__tasalio__;

    const second = start({ integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
    await vi.waitFor(() => expect(sdk.getReplayId()).toBe(id));
    await sdk.flush();
    expect(segments(second.ingest).map((s) => s['seq'])).toEqual([0]);
    expect(second.ingest.requests.find((r) => r.path === '/v1/replay')!.text).toContain('parked page');
  } finally {
    activation.mockRestore();
    document.body.innerHTML = '';
  }
});

// Last in the file: the click's activation lasts as long as the document.
it('someone who clicked while the recorder loaded is there: segment 0 goes without a second click', async () => {
  document.body.innerHTML = '<button>buy</button>';
  const ingest = new Ingest();
  let answer!: () => void;
  const config = new Promise<void>((r) => (answer = r));
  const transport = async (url: string, init: RequestInit) => (url.includes('/v1/config') && (await config), ingest.transport(url, init));
  start({ transport, integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
  await userEvent.click(document.querySelector('button')!);
  answer();
  await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
  await sdk.flush();
  expect(segments(ingest).map((s) => s['seq'])).toEqual([0]);
  document.body.innerHTML = '';
});

describe('bug fixes', () => {
  it('data-tasalio-404 is read once the page has painted: a router renders its 404 page after the route changes', async () => {
    const { ingest } = start({ defaultIntegrations: false, integrations: [sdk.pageviews()] });
    await tick();
    const back = location.pathname;
    history.pushState(null, '', '/missing');
    document.body.innerHTML = '<h1 data-tasalio-404>Not found</h1>';
    await sdk.flush();
    history.replaceState(null, '', back);
    document.body.innerHTML = '';
    expect(events(ingest, '$pageview').map((e) => (e['payload'] as Props)['$not_found'])).toEqual([undefined, true]);
  });

  it('compressing counts against the request deadline: a gzip that never finishes ends the send at the deadline', async () => {
    const { c, ingest } = start({ requestTimeoutMs: 300 });
    const Gzip = globalThis.CompressionStream;
    globalThis.CompressionStream = class {
      readable = new ReadableStream();
      writable = new WritableStream();
    } as unknown as typeof CompressionStream;
    try {
      const reply = await Promise.race([c.send('/v1/batch', JSON.stringify({ pad: 'x'.repeat(2000) }), true), tick(3000).then(() => 'still compressing')]);
      expect(reply).toMatchObject({ status: 0 });
      expect(ingest.requests.filter((r) => r.path === '/v1/batch')).toEqual([]);
    } finally {
      globalThis.CompressionStream = Gzip;
    }
  });

  it('a route change: $engagement belongs to the page left, which is the next page view\'s referrer', async () => {
    const { ingest } = start({ defaultIntegrations: false, integrations: [sdk.pageviews()] });
    await tick(20);
    const back = location.pathname;
    history.pushState(null, '', '/spa-next');
    await sdk.flush();
    history.pushState(null, '', back);
    const left = (events(ingest, '$pageview')[0]!['context'] as Props)['$current_url'];
    expect((events(ingest, '$engagement')[0]!['context'] as Props)['$current_url']).toBe(left);
    expect((events(ingest, '$pageview')[1]!['context'] as Props)).toMatchObject({ $current_url: `${location.origin}/spa-next`, $referrer: left });
  });

  it('a hidden page reads its ids without extending the session', async () => {
    const { c } = start();
    sdk.track('first');
    const [id, begun, last] = localStorage.getItem('tsl_ses')!.split('.');
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.setSystemTime(Date.now() + 60_000);
    sdk.track('while hidden');
    expect(sdk.getSessionId()).toBe(id);
    expect(c.who(false).session_id).toBe(id);
    vi.useRealTimers();
    vi.restoreAllMocks();
    expect(localStorage.getItem('tsl_ses')).toBe(`${id}.${begun}.${last}`);
  });

  it('an opt-out removes every tab\'s queue of the project, and keeps queued errors without their identity', async () => {
    const { c, ingest } = start({ transport: async () => new Response(null, { status: 503 }) });
    sdk.track('queued');
    sdk.captureException(new Error('kept'));
    localStorage.setItem(`${c.qkey.replace(/[^_]+$/, '')}othertab.1`, JSON.stringify({ t: Date.now(), q: [['event', '{"name":"other","device_id":"d"}']] }));
    sdk.optOut();
    expect(Object.keys(localStorage).filter((k) => k.startsWith('tsl_q_'))).toEqual([]);
    const left = c.d!.routes.flatMap((r) => r.q).map((e) => JSON.parse(e.s) as Props);
    expect(left.map((r) => [r['name'] ?? (r['exceptions'] as Props[])[0]!['value'], r['device_id'], r['session_id']])).toEqual([['kept', undefined, undefined]]);
    expect(ingest.wire).toEqual([]);
  });

  it('services.web off stops the automatic page events, events off stops identify too, and a later config restores the code\'s own', async () => {
    const { c, ingest } = start({ defaultIntegrations: false, integrations: [sdk.pageviews()], eventSampleRate: 1 });
    await c.ready;
    apply(c, { services: { web: false, events: false }, event_sample_rate: 0.2 });
    expect(c.o.eventSampleRate).toBe(0.2);
    sdk.page();
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
    sdk.identify('u1');
    apply(c, { services: { events: true } });
    expect(c.o.eventSampleRate).toBe(1);
    sdk.track('back');
    await sdk.flush();
    expect(ingest.wire.map((w) => w.value['name'] ?? w.endpoint)).toEqual(['back']);
    apply(c, { enabled: false });
    sdk.track('paused');
    apply(c, {});
    sdk.track('resumed');
    await sdk.flush();
    expect(ingest.wire.map((w) => w.value['name'])).toEqual(['back', 'resumed']);
  });

  it('persistence memory keeps its ids in memory and reads no queue from storage', async () => {
    localStorage.setItem('tsl_q_x_y.1', JSON.stringify({ t: Date.now(), q: [['event', '{"name":"stale"}']] }));
    const { c } = start({ persistence: 'memory' });
    sdk.track('a');
    expect(sdk.getDeviceId()).toMatch(/^[\da-f-]{36}$/);
    expect(c.d!.size).toBe(1);
    expect(localStorage.getItem('tsl_did')).toBeNull();
  });

  it('a corrupt stored queue is dropped and the others are adopted', async () => {
    const first = start();
    const project = first.c.qkey.replace(/[^_]+$/, '');
    await first.c.close(0);
    delete (globalThis as { __tasalio__?: unknown }).__tasalio__;
    localStorage.setItem(`${project}a.1`, '{broken');
    localStorage.setItem(`${project}b.1`, JSON.stringify({ t: Date.now() - 120_000, q: [['event', JSON.stringify({ name: 'left', timestamp: new Date().toISOString() })]] }));
    const { c } = start();
    expect(c.d!.routes.flatMap((r) => r.q).map((e) => JSON.parse(e.s).name)).toEqual(['left']);
    expect(localStorage.getItem(`${project}a.1`)).toBeNull();
  });

  it('a beforeBreadcrumb that writes to the console runs once per crumb', async () => {
    let calls = 0;
    start({
      integrations: [sdk.breadcrumbs()],
      beforeBreadcrumb: (b: Props) => (calls++, console.log('saw', b['category']), b),
    });
    console.log('hello');
    expect(calls).toBe(1);
  });

  it('a replay the server refused stays off for the rest of the session, on every page', async () => {
    document.body.innerHTML = '<p>page</p>';
    let replays = 0;
    const ingest = new Ingest();
    const transport = async (url: string, init: RequestInit) => (url.includes('/v1/replay') ? (replays++, new Response('{"error":"replay_disabled"}', { status: 403 })) : ingest.transport(url, init));
    start({ transport, integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
    await vi.waitFor(() => expect(sdk.getReplayId()).toBeTruthy());
    await sdk.flush();
    await vi.waitFor(() => expect(sdk.getReplayId()).toBeUndefined());
    await sdk.getClient()!.close(0);
    delete (globalThis as { __tasalio__?: unknown }).__tasalio__;
    start({ transport, integrations: [replay({ sampleRate: 1, minimumDurationMs: 0 })] });
    await tick(200);
    await sdk.flush();
    expect([replays, sdk.getReplayId()]).toEqual([1, undefined]);
    document.body.innerHTML = '';
  });

  it('a thrown string keeps the place the browser says it was thrown', async () => {
    const { ingest } = start({ defaultIntegrations: false, integrations: [sdk.errors()] });
    dispatchEvent(new ErrorEvent('error', { message: 'Uncaught oops', error: 'oops', filename: 'https://app.test/a.js', lineno: 3, colno: 7 }));
    await sdk.flush();
    const sent = ingest.wire.find((w) => w.endpoint === '/v1/errors')!.value as { exceptions: { value: string; stack: Props[] }[] };
    expect(sent.exceptions[0]).toMatchObject({ value: 'Uncaught oops', stack: [{ file: 'https://app.test/a.js', line: 3 }] });
  });

  it('router adapters: a route view by template, none for a failed navigation, and a child\'s absolute path as it is', async () => {
    const { ingest } = start({ defaultIntegrations: false, integrations: [sdk.pageviews()] });
    await tick();
    let after!: (to: { matched: { path: string }[] }, from: unknown, failure?: unknown) => void;
    tasalioVue.install({ config: {} } as never, { router: { afterEach: (fn) => void (after = fn) } });
    const back = location.pathname;
    history.replaceState(null, '', '/vue/7');
    after({ matched: [{ path: '/vue/:id' }] }, {}, new Error('aborted'));
    after({ matched: [{ path: '/vue/:id' }] }, {});
    history.replaceState(null, '', '/teams/7');
    reactRouter({ state: { matches: [{ route: { path: '/teams' } }, { route: { path: '/teams/:id' } }] }, subscribe: () => () => undefined });
    history.replaceState(null, '', back);
    await sdk.flush();
    expect(events(ingest, '$pageview').slice(1).map((e) => [(e['payload'] as Props)['$navigation_type'], (e['context'] as Props)['$route']])).toEqual([['route', '/vue/:id'], ['route', '/teams/:id']]);
  });

  it('nothing is sent before the remote config is read, so what it turns off at start never leaves', async () => {
    const paths: string[] = [];
    const transport = async (url: string) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === '/v1/config') return new Promise<Response>((r) => setTimeout(() => r(Response.json({ services: { errors: false } })), 100));
      return Response.json({ received: 1, rejected: 0, errors: [] }, { status: 202 });
    };
    start({ transport });
    sdk.captureException(new Error('early'));
    await tick(150);
    await sdk.flush();
    expect(paths).toEqual(['/v1/config']);
  });

  it('consent given again and again adds no listener each time', () => {
    start();
    const add = vi.spyOn(window, 'addEventListener');
    for (let i = 0; i < 3; i++) sdk.optOut(), sdk.optIn();
    expect(add.mock.calls.filter(([type]) => type === 'pagehide')).toHaveLength(0);
    add.mockRestore();
  });

  it('a listener that removes itself while called never makes the next one miss its call', () => {
    const { c } = start();
    const seen: string[] = [];
    const off = c.on('x', () => (seen.push('a'), off()));
    c.on('x', () => seen.push('b'));
    c.emit('x');
    expect(seen).toEqual(['a', 'b']);
  });
});
