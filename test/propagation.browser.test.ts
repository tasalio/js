import { afterEach, expect, it, vi } from 'vitest';
import * as sdk from '../packages/browser/src/index';
import { breadcrumbs, pageviews, tracing } from '../packages/browser/src/integrations';
import { Ingest, type Props } from './runner';

// The page's own fetch and XMLHttpRequest, as the SDK's wrappers find them: what the app's requests carried is read here.
const sent: { url: string; headers: Headers }[] = [];
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  sent.push({ url: String(input instanceof Request ? input.url : input), headers: new Headers(init?.headers) });
  return new Response('{}');
};
const xhr: [string, string][] = [];
XMLHttpRequest.prototype.setRequestHeader = function (k: string, v: string) {
  xhr.push([k.toLowerCase(), v]);
};
XMLHttpRequest.prototype.send = function () {};

const tick = () => new Promise((r) => setTimeout(r, 0));
const start = (extra: Props = {}) => {
  const ingest = new Ingest();
  const c = sdk.createClient({ key: 'tsl_pk_test', host: 'https://ingest.test', transport: ingest.transport, filterBots: false, integrations: [pageviews(), breadcrumbs(), tracing()], ...extra } as sdk.BrowserOptions);
  return { c, ingest };
};
const header = (url: string, name: string) => sent.find((r) => r.url === url)?.headers.get(name) ?? null;

afterEach(async () => {
  await sdk.getClient()?.close(0);
  delete (globalThis as { __tasalio__?: unknown }).__tasalio__;
  for (const m of document.head.querySelectorAll('meta[name=traceparent],meta[name=baggage]')) m.remove();
  localStorage.clear();
  sessionStorage.clear();
  for (const c of document.cookie.split(';')) document.cookie = `${c.split('=')[0]!.trim()}=; Max-Age=0; Path=/`;
  sent.length = xhr.length = 0;
});

it('traceparent names the span the page\'s errors and events carry, from before the first page view on', async () => {
  const { ingest } = start({ tracePropagationTargets: ['api.test'] });
  await fetch('https://api.test/early');
  await tick();
  sdk.track('clicked');
  sdk.captureException(new Error('boom'));
  await fetch('https://api.test/late');
  await sdk.flush();
  const [, t, s] = header('https://api.test/late', 'traceparent')!.split('-');
  expect(header('https://api.test/early', 'traceparent')).toBe(header('https://api.test/late', 'traceparent'));
  for (const name of ['$pageview', 'clicked']) expect(ingest.wire.find((w) => w.value['name'] === name)?.value).toMatchObject({ trace_id: t, span_id: s });
  expect(ingest.wire.find((w) => w.endpoint === '/v1/errors')?.value).toMatchObject({ trace_id: t, span_id: s });
  expect(sdk.getClient()!.page.crumbs.find((b) => b.data?.['url'] === 'https://api.test/late')?.data).toMatchObject({ trace_id: t });
});

it('a new session starts a new trace at once, and the page view carries the span its requests name as parent', async () => {
  const { ingest } = start({ tracePropagationTargets: ['api.test'] });
  const trace = async (path: string) => (await fetch(`https://api.test/${path}`), header(`https://api.test/${path}`, 'traceparent')!.split('-'));
  const [, before] = await trace('before');
  sdk.reset();
  const [, afterReset] = await trace('reset');
  expect(afterReset).not.toBe(before);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 31 * 60_000);
    history.pushState({}, '', '/idle');
    await tick();
    const [, t, s] = await trace('idle');
    expect(t).not.toBe(afterReset);
    await sdk.flush();
    expect(ingest.wire.filter((w) => w.value['name'] === '$pageview').at(-1)?.value).toMatchObject({ trace_id: t, span_id: s });
  } finally {
    vi.useRealTimers();
    history.replaceState({}, '', '/');
  }
});

it('a target matches its host and subdomains, never a host that only contains it', async () => {
  start({ tracePropagationTargets: ['api.test'] });
  await fetch('https://eu.api.test/x');
  await fetch('https://api.test.evil.io/x');
  expect(header('https://eu.api.test/x', 'traceparent')).not.toBeNull();
  expect(header('https://api.test.evil.io/x', 'traceparent')).toBeNull();
});

it('the app\'s own traceparent is kept, its baggage gains the identity once, and no identity sends no baggage', async () => {
  start({ tracePropagationTargets: ['api.test'] });
  const mine = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
  await fetch('https://api.test/a', { headers: { traceparent: mine, baggage: 'vendor=1,tasalio.device_id=stale' } });
  expect(header('https://api.test/a', 'traceparent')).toBe(mine);
  expect(header('https://api.test/a', 'baggage')).toBe(`vendor=1,tasalio.device_id=${sdk.getDeviceId()},tasalio.session_id=${sdk.getSessionId()}`);
  const req = new XMLHttpRequest();
  req.open('GET', 'https://api.test/b');
  req.setRequestHeader('baggage', 'vendor=2');
  req.send();
  expect(xhr.filter(([k]) => k === 'baggage')).toEqual([['baggage', `vendor=2,tasalio.device_id=${sdk.getDeviceId()},tasalio.session_id=${sdk.getSessionId()}`]]);
  sdk.optOut();
  await fetch('https://api.test/c');
  expect(header('https://api.test/c', 'traceparent')).not.toBeNull();
  expect(header('https://api.test/c', 'baggage')).toBeNull();
});

it('a server-rendered page\'s meta tags start the trace and, with nothing stored, the device and session', async () => {
  const device = crypto.randomUUID();
  const session = crypto.randomUUID();
  document.head.insertAdjacentHTML('beforeend', `<meta name="traceparent" content="00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"><meta name="baggage" content="tasalio.device_id=${device},tasalio.session_id=${session}">`);
  const { ingest } = start();
  await tick();
  await sdk.flush();
  expect(ingest.wire.find((w) => w.value['name'] === '$pageview')?.value).toMatchObject({ trace_id: '4bf92f3577b34da6a3ce929d0e0e4736', device_id: device, session_id: session });
});
