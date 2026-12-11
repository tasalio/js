import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Core, SPEC, traits as sendTraits } from '../packages/core/src/client';
import { decide, held, retryAfter } from '../packages/core/src/decide';
import { isHtml } from '../packages/core/src/http';
import { Dispatcher, type DispatcherOptions, type Reply, type Send } from '../packages/core/src/dispatcher';
import { Log } from '../packages/core/src/log';
import { capture, exceptions, installNoise, parseStack, type Exception } from '../packages/core/src/errors';
import * as L from '../packages/core/src/limits';
import { newScope, newTrace } from '../packages/core/src/scope';
import { sample } from '../packages/core/src/trace';
import { clean, reducePage, reducePath, reduceUrl } from '../packages/core/src/normalize';
import { redactText, sensitive } from '../packages/core/src/redact';
import { parseTraits } from '../packages/core/src/traits';
import { fnv } from '../packages/core/src/util';
import { pattern } from './runner';
import blocked from '../spec/contracts/blocked-ids.json';
import bots from '../spec/contracts/bot-user-agents.json';
import patterns from '../spec/contracts/redact-patterns.json';
import keys from '../spec/contracts/redacted-keys.json';
import filter from '../spec/contracts/inbound-filter.json';
import limits from '../spec/contracts/limits.json';
import traitNames from '../spec/contracts/reserved-traits.json';
import privacy from '../spec/fixtures/privacy.json';
import responses from '../spec/fixtures/responses.json';
import sampling from '../spec/fixtures/sampling.json';
import stacks from '../spec/fixtures/stacks.json';
import traits from '../spec/fixtures/traits.json';
import browserSpec from '../tasalio-spec.json';
import nodeSpec from '../packages/node/tasalio-spec.json';

type Case = Record<string, unknown>;
type Props = Record<string, unknown>;
/** Cases no package here can run, each with its reason in a tasalio-spec.json. */
const skipped: Record<string, string> = { ...browserSpec.skipped, ...nodeSpec.skipped };
const fixture = (name: string, fn: () => void) => (skipped[name] ? it.skip : it)(name, fn);

describe('responses.json', () => {
  for (const c of responses.cases as Case[]) {
    for (const client of 'fault' in c ? [] : [false, true]) {
      const want = { ...c, ...(client ? (c['client'] as Case | undefined) : undefined) };
      it(`${String(c['name'])}${client ? ' (client)' : ''}`, () => {
        const h = (c['headers'] ?? {}) as Record<string, string>;
        const get = (k: string) => Object.entries(h).find(([x]) => x.toLowerCase() === k)?.[1];
        const at = Date.now();
        const ra = get('retry-after')?.replace(/<<now\+(\d+)s as HTTP-date>>/, (_, s) => new Date(at + Number(s) * 1000).toUTCString());
        const d = decide(Number(c['status']), c['body'], retryAfter(ra, at), get('x-ratelimit-categories') ?? '', { client, html: isHtml(get('content-type') ?? null) });
        expect(d.action).toBe(want['action']);
        if (typeof want['wait'] === 'number') expect(Math.abs(d.wait - (want['wait'] as number))).toBeLessThanOrEqual(1);
        if (want['wait'] === 'escalating') expect(d.wait).toBe(0);
        expect(!!d.network).toBe(want['wait'] === 'network');
        if (c['categories']) {
          const own = c['endpoint'] === '/v1/errors' ? ['error'] : ['event', 'identify'];
          expect(held(own, d.categories)).toEqual(c['categories']);
        }
        if (c['billing'] !== undefined) expect(!!d.billing).toBe(c['billing']);
      });
    }
  }
});

it('408 and 503 without Retry-After wait a local 10 s; with it, the server\'s wait', () => {
  expect(decide(408, null, 0)).toMatchObject({ action: 'retry', wait: 10, local: true });
  expect(decide(503, null, 0)).toMatchObject({ action: 'retry', wait: 10, local: true });
  expect(decide(408, null, 30)).toMatchObject({ action: 'retry', wait: 30, local: false });
  expect(decide(503, null, 30)).toMatchObject({ action: 'retry', wait: 30, local: false });
});

describe('privacy.json', () => {
  const page = (s: string) => reduceUrl(s, reducePage);
  const reduce: Record<string, (s: string, c: Case) => unknown> = {
    path: reducePath,
    url: (s) => reduceUrl(s),
    page,
    screen: page,
    text: (s, c) => redactText(s, (c['redactValues'] as string[] | undefined) ?? []),
    key: (s, c) => sensitive(s, (c['redactedKeys'] as string[]).map(pattern)),
  };
  for (const c of (privacy.cases as Case[]).filter((c) => c['kind'] !== 'headers'))
    fixture(String(c['name']), () => expect(reduce[String(c['kind'])]!(String(c['in']), c)).toBe(c['out'] ?? c['filtered']));
});

describe('exceptions', () => {
  it('walks every error of an AggregateError depth first, each with its cause', () => {
    const agg = new AggregateError([new Error('a', { cause: new Error('a cause') }), new Error('b')], 'all', { cause: new Error('agg cause') });
    expect(exceptions(agg).list.map((e) => e.value)).toEqual(['all', 'agg cause', 'a', 'a cause', 'b']);
  });
  it('a rejected Event says what happened, and an ErrorEvent is its error', () => {
    expect(exceptions(new Event('error')).list[0]).toMatchObject({ type: 'Event', value: 'Rejected with an Event: error' });
    const inner = new Error('inner');
    expect(exceptions(Object.assign(new Event('error'), { error: inner })).list[0]!.value).toBe('inner');
  });
});

describe('stacks.json', () => {
  for (const c of stacks.cases as Case[]) fixture(String(c['name']), () => expect(parseStack(c['stack'])).toEqual(c['frames']));
});

describe('traits.json', () => {
  for (const c of traits.cases as Case[]) {
    it(String(c['name']), () => {
      const expand = (v: unknown): unknown =>
        typeof v === 'string'
          ? v.replace(/<<(\d+) (.)( quoted)?>>/g, (_, n, ch, q) => (q ? JSON.stringify(ch.repeat(Number(n))) : ch.repeat(Number(n))))
          : Array.isArray(v) ? v.map(expand) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)])) : v;
      const out = parseTraits(expand(c['in']) as never);
      const json = (m: Record<string, unknown>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, JSON.stringify(v)]));
      const want = expand(c['out']) as { set: object; setOnce: object; unset: string[]; drops: object[] };
      expect({ set: json(out.set), setOnce: json(out.setOnce), unset: out.unset }).toEqual({ set: want.set, setOnce: want.setOnce, unset: want.unset });
      expect(out.drops).toEqual(expect.arrayContaining(want.drops));
      expect(out.drops.length).toBe(want.drops.length);
    });
  }
});

describe('sampling.json', () => {
  for (const c of sampling.cases) it(c.unit, () => expect(fnv(c.unit)).toBeCloseTo(c.hash, 12));
});

it('an anonymous async V8 frame keeps its file', () => {
  expect(parseStack('Error\n    at async file:///srv/a.js:3:5')).toEqual([{ file: '/srv/a.js', line: 3, col: 4, in_app: true }]);
});

it('in_app takes only app schemes: masked, in-app-browser and extension frames are not app code', () => {
  const files = [
    'webkit-masked-url://hidden/',
    'iabjs://injected.js',
    'ms-browser-extension://abc/x.js',
    'resource://gre/modules/x.js',
    'https://x.test/app.js',
    'blob:https://x.test/0f3a',
    'capacitor://localhost/main.js',
    'webpack-internal:///./src/app.js',
    'webpack-internal:///./node_modules/lib/index.js',
    'C:\\srv\\app.js',
    '/srv/app.js',
  ];
  const stack = 'Error\n' + files.map((f) => `    at f (${f}:1:1)`).join('\n');
  expect(Object.fromEntries(parseStack(stack).reverse().map((f) => [f.file, f.in_app]))).toEqual({
    'webkit-masked-url://hidden/': false,
    'iabjs://injected.js': false,
    'ms-browser-extension://abc/x.js': false,
    'resource://gre/modules/x.js': false,
    'https://x.test/app.js': true,
    'blob:https://x.test/0f3a': true,
    'capacitor://localhost/main.js': true,
    'webpack-internal:///./src/app.js': true,
    'webpack-internal:///./node_modules/lib/index.js': false,
    'C:\\srv\\app.js': true,
    '/srv/app.js': true,
  });
});

describe('value patterns in a backtracking engine', () => {
  /** The contract's patterns exactly as written, with no shortcut. */
  const asWritten = (text: string): string => {
    for (const p of patterns.patterns as Case[]) {
      if (p['check']) continue;
      text = text.replace(new RegExp(String(p['pattern']), `g${String(p['flags'] ?? '')}`), String(p['replace']));
    }
    return text;
  };
  const unchecked = (text: string): string => {
    const kept = (patterns.patterns as Case[]).filter((p) => p['check']).map((p) => new RegExp(String(p['pattern']), String(p['flags'] ?? '')));
    return kept.some((re) => re.test(text)) ? '' : text;
  };

  it('replaces what the patterns as written replace, whatever run comes before a scheme or a key name', () => {
    const parts = ['://', 'user:pw123456@', 'https', 'a1+.-', '999', ' ', 'my_token', '_secret = ', 'password: "', 'hunter2hunter2', 'x.y-z_', '?api_key=', '&', ';', '=', ':', '@', '/path', '"', '\n', 'tokentoken', 'ab'];
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    for (let i = 0; i < 3000; i++) {
      const text = Array.from({ length: 2 + (next() % 9) }, () => parts[next() % parts.length]).join('');
      if (unchecked(text)) expect(redactText(text), JSON.stringify(text)).toBe(asWritten(text));
    }
  });

  it('a long run with nothing to find costs its length, not its square', () => {
    const started = performance.now();
    for (const run of ['x'.repeat(33_000), `token ${'deadbeef'.repeat(4000)}`, `see https://a.test/x by dana@example.com ${'Zm9v'.repeat(8000)}`]) expect(redactText(run)).toBe(run);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe('the error valve (spec section 7.4)', () => {
  class Valved extends Core {
    scope = () => scope;
    actor = () => ({ user_id: `u${n++}` });
    setUser(): void {}
    send = async (): Promise<Reply> => ({ status: 202, body: null, retryAfter: 0, categories: '' });
  }
  const scope = newScope();
  let n = 0;
  const boom = (message: string, type = 'Error') => Object.assign(new Error(message), { name: type, stack: '' });

  it('sends maxErrorsPerMinute of one shape across actors, counts the rest, and opens again a minute later', () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    const c = new Valved({ key: 'tsl_sk_test', maxErrorsPerMinute: 3 }, 'test', '0', false);
    const sent = () => Array.from({ length: 5 }, () => capture(c, boom('storm'))).filter(Boolean).length;
    expect(sent()).toBe(3);
    expect(capture(c, boom('another shape'))).not.toBe('');
    vi.advanceTimersByTime(60_000);
    expect(sent()).toBe(3);
    vi.useRealTimers();
  });

  it('a client sends 10 automatic captures of one type, then one every 10 seconds; manual ones are not limited by type', () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    const c = new Valved({ key: 'tsl_pk_test' }, 'test', '0', true);
    const auto = (i: number) => capture(c, boom(`auto ${i}`, 'TypeError'), { mechanism: 'onerror', handled: false });
    expect(Array.from({ length: 15 }, (_, i) => auto(i)).filter(Boolean)).toHaveLength(10);
    expect(capture(c, boom('by hand', 'TypeError'))).not.toBe('');
    vi.advanceTimersByTime(10_000);
    expect([auto(20), auto(21)].filter(Boolean)).toHaveLength(1);
    vi.useRealTimers();
  });
});

describe('tracestate threshold', () => {
  it('is OpenTelemetry\'s rejection threshold without trailing zeros', () => {
    const ts = (rate: number) => sample(newTrace(), rate).ts;
    expect([ts(0.5), ts(0.25), ts(0.1)?.slice(0, 12), ts(1)]).toEqual(['ot=th:8', 'ot=th:c', 'ot=th:e66666', undefined]);
  });
});

describe('contracts', () => {
  it('limits match the server', () => {
    const b = limits.batch;
    const e = limits.errors;
    const t = limits.traits;
    expect([L.MAX_BODY_BYTES, L.MAX_BATCH_ITEMS, L.MAX_PROPS, L.MAX_STRING, L.MAX_DEPTH]).toEqual([limits.request.maxBodyBytes, b.maxItems, b.maxPropertiesPerEvent, b.maxStringBytes, b.maxNestingDepth]);
    expect([L.MAX_ERROR_ITEMS, L.MAX_EXCEPTIONS, L.MAX_FRAMES, L.MAX_TYPE, L.MAX_MESSAGE, L.MAX_STACK_RAW, L.MAX_FRAME_STRING, L.MAX_BREADCRUMBS, L.MAX_TAGS, L.MAX_TAG_KEY, L.MAX_TAG_VALUE]).toEqual([
      e.maxItems, e.maxExceptions, e.maxFrames, e.maxTypeBytes, e.maxMessageBytes, e.maxStackRawBytes, e.maxFrameStringBytes, e.maxBreadcrumbs, e.maxTags, e.maxTagKeyBytes, e.maxTagValueBytes,
    ]);
    expect([L.MAX_TRAIT_VALUE, L.MAX_TRAIT_KEY, L.MAX_TRAITS]).toEqual([t.maxValueBytes, t.maxKeyBytes, t.maxKeysPerRequest]);
  });
  it('names and noise match the server', () => {
    expect(L.BLOCKED_IDS).toEqual(blocked.blocked);
    expect(L.RESERVED_TRAITS).toEqual(traitNames.canonical);
    expect(L.TRAIT_ALIASES).toEqual(traitNames.aliases);
    expect(L.DENY_MESSAGES).toEqual(filter.denyMessageSubstrings);
    expect(L.NON_APP_SCHEMES).toEqual(filter.nonAppFrameSchemes);
    expect(L.BROWSER_NOISE.map(String)).toEqual(filter.browserNoisePatterns);
    expect(L.SENSITIVE).toEqual(keys.keys);
    expect(L.BOTS).toEqual(bots.substrings);
  });
  it('$spec is the vendored spec version, and every tasalio-spec.json implements it', () => {
    const vendored = readFileSync(new URL('../spec/VERSION', import.meta.url), 'utf8').trim();
    expect(SPEC).toBe(vendored);
    for (const f of ['../tasalio-spec.json', '../packages/node/tasalio-spec.json', '../packages/react-native/tasalio-spec.json']) expect(JSON.parse(readFileSync(new URL(f, import.meta.url), 'utf8')).spec).toBe(vendored);
  });
  it('the value patterns are the contract\'s', () => {
    expect(L.REDACT.map(([re, replace, check]) => ({ pattern: re.source, flags: re.flags.replace('g', ''), replace, ...(check ? { check } : {}) }))).toEqual(
      patterns.patterns.map((p: Case) => ({ pattern: new RegExp(String(p['pattern']), String(p['flags'] ?? '')).source, flags: String(p['flags'] ?? ''), replace: p['replace'], ...(p['check'] ? { check: p['check'] } : {}) })),
    );
    expect(L.REDACT_MIN_BYTES).toBe(patterns.minBytes);
  });
});

describe('dispatcher', () => {
  const log = new Log();
  const make = (send: Send, extra: Partial<DispatcherOptions> = {}) => new Dispatcher({ send, log, maxQueueSize: 1000, context: '{}', ...extra });
  const reply = (status: number, headers: Partial<Reply> = {}): Reply => ({ status, body: null, retryAfter: 0, categories: '', ...headers });
  const event = (pad = 0) => JSON.stringify({ name: 'e', timestamp: new Date().toISOString(), p: 'x'.repeat(pad) });

  it('caps the queue in bytes, oldest events first, errors kept', () => {
    const d = make(async () => reply(202), { maxQueueBytes: 10_000 });
    d.push('error', event(3000));
    for (let i = 0; i < 10; i++) d.push('event', event(1000));
    expect(d.bytes).toBeLessThanOrEqual(10_000);
    expect(d.routes[0]!.q).toHaveLength(1);
  });

  it('a log flood fills only the log queue: events, identifies and errors stay', () => {
    const d = make(async () => reply(202), { maxQueueSize: 10, maxQueueBytes: 10_000 });
    d.routes.push({ path: '/v1/logs', cats: ['log'], max: 1000, q: [] });
    d.push('event', event());
    d.push('identify', event());
    d.push('error', event());
    for (let i = 0; i < 100; i++) d.push('log', event(200));
    expect(d.routes.map((r) => r.q.length)).toEqual([1, 2, 10]);
    expect(d.routes[2]!.q.reduce((n, e) => n + e.n, 0)).toBeLessThanOrEqual(10_000);
  });

  it('a client reports what it cost with its first batch, then once a minute, and again when the report was not accepted', async () => {
    const bodies: Props[] = [];
    let status = 0;
    const d = make(async (_path, body) => (bodies.push(JSON.parse(body)), reply(status)), { client: true });
    d.initMs = 3.2;
    d.push('event', event());
    d.push('event', event());
    await d.flush();
    status = 202;
    await d.flush(true);
    d.push('event', event());
    await d.flush();
    expect(bodies.map((b) => (b['client_report'] as Props | undefined)?.['overhead'])).toEqual([
      { init_ms: 3.2, queue_high_water: 2, requests: 0, bytes_raw: 0 },
      { init_ms: 3.2, queue_high_water: 2, requests: 1, bytes_raw: expect.any(Number) },
      // The batch was halved after the failure, so the two records left in two requests.
      undefined,
      undefined,
    ]);
  });

  it('coming online lifts its own backoff, not a 429 hold', async () => {
    let status = 429;
    const d = make(async () => reply(status, { retryAfter: 600 }));
    d.push('event', event());
    await d.flush();
    d.online();
    expect(d.isHeld(['event'])).toBe(true);
    status = 0;
    d.push('error', event());
    await d.flush();
    expect(d.isHeld(['error'])).toBe(true);
    d.online();
    expect(d.isHeld(['error'])).toBe(false);
  });

  it('a 503 without Retry-After holds 10 s, which an explicit flush lifts; one with it holds through a flush', async () => {
    let r = reply(503);
    const d = make(async () => r);
    d.push('event', event());
    expect(await d.flush()).toBe(false);
    expect(d.nextIn()).toBeGreaterThan(9000);
    expect(d.isHeld(['event'], true)).toBe(false);
    r = reply(503, { retryAfter: 60 });
    expect(await d.flush(true)).toBe(false);
    expect(d.isHeld(['event'], true)).toBe(true);
  });

  it('an endpoint that never answers is backed off further, not retried every 3 seconds', async () => {
    const d = make(async () => reply(0));
    d.push('event', event());
    for (let i = 0; i < 3; i++) {
      (d as unknown as { until: Map<string, number> }).until.clear();
      await d.flush();
    }
    expect(d.size).toBe(0);
    d.push('event', event());
    await d.flush();
    const wait = (d as unknown as { until: Map<string, number> }).until.get('event')! - performance.now();
    expect(wait).toBeGreaterThan(4500);
  });
});

describe('debug ids (spec section 24)', () => {
  it('reads _debugIds (Turbopack), with ours first for the same file', () => {
    const g = globalThis as Record<string, unknown>;
    let hook!: (list: unknown) => void;
    installNoise({ on: (_: string, fn: (list: unknown) => void) => (hook = fn) } as never);
    g['_debugIds'] = { 'Error\n    at x (https://a.test/_next/static/chunks/a.js:1:1)': 'turbo-a', 'Error\n    at x (https://a.test/b.js:1:1)': 'turbo-b' };
    g['_tasalioDebugIds'] = { 'Error\n    at y (https://a.test/b.js:1:5)': 'ours-b' };
    try {
      const list: Exception[] = [{ type: 'Error', value: 'x', stack: [{ file: 'https://a.test/_next/static/chunks/a.js' }, { file: 'https://a.test/b.js' }] } as Exception];
      hook(list);
      expect(list[0]!.stack.map((f) => f.debug_id)).toEqual(['turbo-a', 'ours-b']);
    } finally {
      delete g['_debugIds'];
      delete g['_tasalioDebugIds'];
    }
  });
});

class TestClient extends Core {
  readonly page = newScope();
  sent: string[] = [];
  constructor(o: Record<string, unknown> = {}) {
    super({ key: 'tsl_pk_test', ...o }, 'test', '0.0.0', true);
  }
  scope() {
    return this.page;
  }
  actor() {
    return {};
  }
  setUser() {}
  async send(_path: string, body: string): Promise<Reply> {
    this.sent.push(body);
    return { status: 202, body: null, retryAfter: 0, categories: '' };
  }
}

it('the client rate limit refills on a monotonic clock, so a wall clock moved back never blocks capture', async () => {
  const wall = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const mono = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const c = new TestClient();
  try {
    for (let i = 0; i < 100; i++) expect(c.submit('event', { name: 'e' })).toBe(true);
    expect(c.submit('event', { name: 'e' })).toBe(false);
    wall.mockReturnValue(1_800_000_000_000 - 3_600_000);
    mono.mockReturnValue(3000);
    expect(c.submit('event', { name: 'e' })).toBe(true);
  } finally {
    wall.mockRestore();
    mono.mockRestore();
    await c.close(0);
  }
});

it("an app's own traceparent stays as it set it, on fetch and on XMLHttpRequest", async () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g['window'], fetch: g['fetch'], XMLHttpRequest: g['XMLHttpRequest'] };
  const fetched: Headers[] = [];
  const set: string[][] = [];
  class XHR {
    open() {}
    setRequestHeader(k: string, v: string) {
      set.push([k.toLowerCase(), v]);
    }
    addEventListener() {}
    send() {}
  }
  Object.assign(g, { window: g, XMLHttpRequest: XHR, fetch: async (_: unknown, init?: RequestInit) => (fetched.push(new Headers(init?.headers)), new Response('')) });
  try {
    vi.resetModules();
    const { onRequest } = await import('../packages/core/src/patch');
    const off = onRequest(() => ({ headers: { traceparent: 'ours', tracestate: 'ot=th:8', baggage: 'tasalio.device_id=d' } }));
    await fetch('https://api.test/a', { headers: { traceparent: 'app', baggage: 'k=v' } });
    await fetch('https://api.test/b');
    const x = new XHR();
    x.open();
    x.setRequestHeader('traceparent', 'app');
    x.send();
    off();
    expect(fetched.map((h) => [h.get('traceparent'), h.get('tracestate'), h.get('baggage')])).toEqual([
      ['app', null, 'k=v,tasalio.device_id=d'],
      ['ours', 'ot=th:8', 'tasalio.device_id=d'],
    ]);
    expect(set.filter(([k]) => k !== 'baggage')).toEqual([['traceparent', 'app']]);
  } finally {
    Object.assign(g, saved);
    if (saved.window === undefined) delete g['window'];
    if (saved.XMLHttpRequest === undefined) delete g['XMLHttpRequest'];
  }
});

it('normalising reads own data properties only: no getter and no proxy get trap runs', () => {
  let calls = 0;
  const input = {
    a: { y: 2, get x() {
      calls++;
      return 1;
    } },
    p: new Proxy({ k: 1 }, { get: () => (calls++, 'trap') }),
  };
  expect(clean(input, { redact: [] })).toEqual({ a: { y: 2, x: '[Getter]' }, p: { k: 1 } });
  expect(calls).toBe(0);
});

it('traits and per-call tags go through redactedKeys like every other surface', async () => {
  const c = new TestClient({ redactedKeys: ['internal_code'] });
  try {
    sendTraits(c, 'u1', { $set: { api_token: 't', internal_code: 'c', plan: 'pro' }, $set_once: { password: 'p' } });
    capture(c, new Error('x'), { tags: { auth_token: 'a', internal_code: 'c', region: 'eu' } });
    const queued = (path: string) => JSON.parse(c.d!.routes.find((r) => r.path === path)!.q[0]!.s);
    const identify = queued('/v1/batch');
    expect([identify.$set, identify.$set_once]).toEqual([{ api_token: '[Filtered]', internal_code: '[Filtered]', plan: 'pro' }, { password: '[Filtered]' }]);
    expect(queued('/v1/errors').tags).toEqual({ auth_token: '[Filtered]', internal_code: '[Filtered]', region: 'eu' });
  } finally {
    await c.close(0);
  }
});

it('a clock that goes back, as a mocked performance.now does, never blocks capture', async () => {
  const mono = vi.spyOn(performance, 'now').mockReturnValue(1_800_000_000_000);
  const c = new TestClient();
  try {
    expect(c.submit('event', { name: 'e' })).toBe(true);
    mono.mockReturnValue(0);
    expect(c.submit('event', { name: 'e' })).toBe(true);
  } finally {
    mono.mockRestore();
    await c.close(0);
  }
});
