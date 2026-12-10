import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from '../packages/browser/src/index';
import { pageviews } from '../packages/browser/src/integrations';
import { replay } from '../packages/browser/src/replay';
// Loaded up front: replay imports it on demand over the network, which fake time would otherwise outrun.
import '../packages/browser/src/recorder';
import hostile from '../spec/fixtures/hostile.json';
import spec from '../tasalio-spec.json';
import { check, Ingest, options, run, scenarios, type Call, type Props } from './runner';

const skip: Record<string, string> = spec.skipped;

function storage() {
  const cookies = Object.fromEntries(
    document.cookie
      .split(';')
      .map((c) => c.trim().split('='))
      .filter(([k, v]) => k && v)
      .map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]),
  );
  return { empty: !localStorage.length && !sessionStorage.length && !Object.keys(cookies).length, cookies, local: { ...localStorage }, session: { ...sessionStorage } };
}

function wipe() {
  localStorage.clear();
  sessionStorage.clear();
  for (const c of document.cookie.split(';')) {
    const name = c.split('=')[0]!.trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  }
  delete (globalThis as { __tasalio__?: unknown }).__tasalio__;
}

let tick: ReturnType<typeof setInterval> | undefined;
const interact = () => {
  const el = document.createElement('button');
  el.textContent = 'tap';
  document.body.append(el);
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
  tick ??= setInterval(() => {
    el.textContent = String(Date.now());
    el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: Date.now() % 500 }));
  }, 500);
};

describe('browser fixtures', () => {
  beforeEach(() => {
    wipe();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  });
  afterEach(async () => {
    clearInterval(tick);
    tick = undefined;
    await sdk.getClient()?.close(0);
    vi.useRealTimers();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    wipe();
  });

  it('sends a gzipped batch as a simple request: text/plain, the key and the compression in the query, no other header', async () => {
    const seen: { url: URL; init: RequestInit }[] = [];
    const ingest = new Ingest();
    const transport = (url: string, init: RequestInit = {}) => (seen.push({ url: new URL(url), init }), ingest.transport(url, init));
    const c = sdk.createClient({ key: 'tsl_pk_test', host: 'https://ingest.test', transport, filterBots: false } as sdk.BrowserOptions);
    await c.ready;
    for (let i = 0; i < 20; i++) sdk.track('big', { pad: 'x'.repeat(200) });
    await vi.advanceTimersByTimeAsync(0);
    await sdk.flush();
    const batch = seen.find((r) => r.url.pathname === '/v1/batch')!;
    expect(batch.url.search).toBe('?_k=tsl_pk_test&compression=gzip');
    expect([...new Headers(batch.init.headers)]).toEqual([['content-type', 'text/plain']]);
    expect(batch.init.referrerPolicy).toBe('strict-origin');
    expect(JSON.parse(ingest.requests.find((r) => r.path === '/v1/batch')!.text).sent_at).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    expect(ingest.requests.map((r) => r.text).join().match(/xxxxxxxxxx"/g)).toHaveLength(20);
  });

  for (const s of scenarios(['common', 'browser', 'consent', 'replay', 'config'])) {
    const test = skip[s.name] ? it.skip : it;
    test(s.name, async () => {
      const ingest = new Ingest(s.respond, { body: s.config, status: s.configStatus, lib: 'tasalio-browser' });
      const sent: { url: string; headers: string[] }[] = [];
      const transport = (url: string, init: RequestInit = {}) => {
        if (!navigator.onLine) return Promise.reject(new TypeError('offline'));
        sent.push({ url, headers: [...new Headers(init.headers)].map(([k, v]) => `${k}: ${v}`) });
        return ingest.transport(url, init);
      };
      const logged: string[] = [];
      const logger = { debug: () => logged.push('debug'), warn: () => logged.push('warn'), error: () => logged.push('error'), info: () => logged.push('info'), log: () => logged.push('info') };
      const o = options(s.options, sdk);
      // The landing page view is the pageviews integration's, as in an app started with init().
      const integrations = 'replay' in o ? [replay(o['replay'] as Props)] : s.capability === 'consent' ? [pageviews()] : [];
      delete o['replay'];
      const c = sdk.createClient({ key: 'tsl_pk_test', host: 'https://ingest.test', transport, logger, integrations, filterBots: false, ...o } as sdk.BrowserOptions);
      await c.ready;
      await vi.advanceTimersByTimeAsync(0);
      const call: Call = (step, nested) => {
        const a = step.args ?? [];
        switch (step.do) {
          case 'withScope':
            return sdk.withScope(() => nested(step.steps ?? []));
          case 'advance':
            // A long wait is an idle one: nobody is at the page.
            if (Number(a[0]) >= 300_000) tick = void clearInterval(tick);
            return vi.advanceTimersByTimeAsync(Number(a[0]));
          case 'interact':
            return interact();
          case 'offline':
          case 'online':
            Object.defineProperty(navigator, 'onLine', { value: step.do === 'online', configurable: true });
            window.dispatchEvent(new Event(step.do));
            return vi.advanceTimersByTimeAsync(0);
          case 'replayEnd':
            Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
            document.dispatchEvent(new Event('visibilitychange'));
            Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
            return;
          case 'flush':
            return vi.advanceTimersByTimeAsync(0).then(() => sdk.flush()).then(async (ok) => (await vi.advanceTimersByTimeAsync(0), ok));
          default: {
            const fn = (sdk as unknown as Record<string, (...x: unknown[]) => unknown>)[step.do];
            if (typeof fn !== 'function') throw new Error(`no ${step.do} in @tasalio/browser`);
            return fn(...a);
          }
        }
      };
      await run(s.steps, call, { key: 'tsl_pk_test' });
      check(s.expect ?? {}, ingest, { logged, storage, key: 'tsl_pk_test' });
      for (const r of sent) {
        expect(r.headers.filter((h) => !h.startsWith('content-type: text/plain')), r.url).toEqual([]);
        expect(new URL(r.url).searchParams.get('_k'), r.url).toBe('tsl_pk_test');
      }
    });
  }
});

describe('hostile.json, the cases only a browser has', () => {
  type Case = { name: string; capability: string; options?: Props; steps: { do: string; args?: unknown[]; returns?: unknown }[]; expect?: Props };
  for (const c of (hostile.cases as Case[]).filter((c) => c.capability === 'browser'))
    it(c.name, async () => {
      wipe();
      const at = location.href;
      if (c.options?.['$runtime'] === 'longUrl') history.replaceState(null, '', `/${'p'.repeat(600)}`);
      const ingest = new Ingest();
      const logged: string[] = [];
      const logger = { debug: () => logged.push('debug'), info: () => logged.push('info'), warn: () => logged.push('warn'), error: () => logged.push('error') };
      try {
        sdk.createClient({ key: 'tsl_pk_test', host: 'https://ingest.test', transport: ingest.transport, logger, filterBots: false, ...options(c.options) } as sdk.BrowserOptions);
        await run(c.steps, (step) => (sdk as unknown as Record<string, (...a: unknown[]) => unknown>)[step.do]!(...(step.args ?? [])));
        const { requests, ...rest } = c.expect ?? {};
        for (const [path, n] of Object.entries((requests as Record<string, number>) ?? {})) expect(ingest.requests.filter((r) => r.path === path), path).toHaveLength(n);
        check(rest, ingest, { logged });
      } finally {
        history.replaceState(null, '', at);
        await sdk.getClient()?.close(0);
        wipe();
      }
    });
});
