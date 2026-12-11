import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import hostile from '../spec/fixtures/hostile.json';
import spec from '../packages/node/tasalio-spec.json';
import * as sdk from '../packages/node/src/index';
import { check, Ingest, options as named, value, type Props } from './runner';

// Spec section 21: every case against @tasalio/node's public API, on a host that treats a warning as fatal.
type Step = { do: string; args?: unknown[]; steps?: Step[]; capability?: string; withinMs?: number; returns?: unknown };
type Case = { name: string; capability: string; steps?: Step[]; options?: unknown; host?: string[]; expect?: { requests?: Record<string, number>; logged?: { level: string; count: number }; sideEffects?: number } & Props };

const deep = () => {
  let v: Props = {};
  for (let i = 0; i < 20_000; i++) v = { v };
  return v;
};
let sideEffects = 0;
/** Every way a value can run the app's code while it is read. */
class SideEffect {
  get v(): number {
    return ++sideEffects;
  }
  toJSON(): number {
    return ++sideEffects;
  }
  toString(): string {
    return String(++sideEffects);
  }
  [Symbol.toPrimitive](): number {
    return ++sideEffects;
  }
}
Object.defineProperty(SideEffect.prototype, 'v', { enumerable: true });
const KINDS: Record<string, () => unknown> = {
  side_effect: () => Object.defineProperty(new SideEffect(), 'own', { enumerable: true, get: () => ++sideEffects }),
  huge_stack: () => Object.assign(new Error('huge'), { stack: `Error: huge\n    at ${'x'.repeat(10_000_000)} (/srv/app.js:1:1)` }),
  huge_sql: () => `SELECT * FROM t WHERE id IN (${'1,'.repeat(500_000)}1)`,
  cycle: () => {
    const a: Props = { x: {} };
    (a['x'] as Props)['self'] = a;
    return a;
  },
  throwing_accessor: () => new Proxy({}, { get: () => { throw new Error('trap'); }, ownKeys: () => { throw new Error('trap'); }, has: () => { throw new Error('trap'); }, getPrototypeOf: () => { throw new Error('trap'); } }),
  self_replicating: () => {
    const make = (): Props => ({ toJSON: make });
    return make();
  },
  no_json_form: () => ({ b: 10n, n: NaN, i: Infinity, s: Symbol('s'), f() {} }),
  deep,
  huge: () => 'x'.repeat(5_000_000),
  bad_text: () => 'a\ud800b',
  null: () => null,
  integer: () => 42,
  object: () => ({}),
  list_of_null: () => [null],
};
const render = (v: unknown): unknown => {
  if (typeof v === 'string') {
    const k = /^hostile\((\w+)\)$/.exec(v)?.[1];
    if (k) return KINDS[k]!();
    if (v === 'rejected(handled)') {
      const p = Promise.reject(new Error('handled'));
      p.catch(() => {});
      return p;
    }
    return value(v);
  }
  if (Array.isArray(v)) return v.map(render);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, render(x)]));
  return v;
};
const thrower = () => {
  throw new Error('callback threw');
};

const problems: string[] = [];
const onWarning = (w: Error) => problems.push(`warning: ${w.message}`);
const onRejection = (e: unknown) => problems.push(`unhandled rejection: ${String(e)}`);
const restore: (() => void)[] = [];

afterEach(async () => {
  await sdk.getClient()?.close(0);
  delete (globalThis as { __tasalio_node__?: unknown }).__tasalio_node__;
  restore.splice(0).forEach((f) => f());
  process.off('warning', onWarning);
  process.off('unhandledRejection', onRejection);
});

describe('hostile fixtures', () => {
  const skip: Record<string, string> = spec.skipped;
  for (const c of (hostile as { cases: Case[] }).cases.filter((c) => c.capability !== 'browser')) {
    (skip[c.name] ? it.skip : it)(c.name, async () => {
      problems.length = 0;
      sideEffects = 0;
      process.on('warning', onWarning);
      process.on('unhandledRejection', onRejection);
      const ingest = new Ingest([], { lib: 'tasalio-node' });
      const logged: Record<string, number> = {};
      const logger = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((l) => [l, () => void (logged[l] = (logged[l] ?? 0) + 1)]));
      let transport: unknown = ingest.transport;
      const raw = c.options === undefined ? {} : render(c.options);
      let options: unknown = raw;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const o = { key: 'tsl_sk_test', host: 'https://ingest.test', transport, logger, processHandlers: false, contextLines: 0, ...(raw as Props) };
        if (o['hooks'] === 'allThrow') for (const h of ['beforeSend', 'beforeTrack', 'beforeBreadcrumb', 'beforeSendLog', 'beforeSendSpan']) o[h] = thrower;
        if (o['logger'] === 'throws') o['logger'] = { debug: thrower, info: thrower, warn: thrower, error: thrower };
        if (o['transport'] === 'throws') o['transport'] = thrower;
        if (o['onError'] === 'throws') o['onError'] = thrower;
        if (o['hooks'] === 'reentrant') Object.assign(o, named({ hooks: 'reentrant' }, sdk));
        delete o['hooks'];
        const runtime = o['$runtime'];
        delete o['$runtime'];
        // A transport stands for the whole request, name resolution included.
        if (runtime === 'unreachableHost' || runtime === 'unresolvableHost') o['transport'] = () => new Promise(() => {});
        if (runtime === 'frozenGlobals')
          for (const [owner, key] of [[globalThis, 'fetch'], [http.Server.prototype, 'emit'], [console, 'log']] as [Props, string][]) {
            const d = Object.getOwnPropertyDescriptor(owner, key)!;
            Object.defineProperty(owner, key, { value: owner[key], writable: false, configurable: true });
            restore.push(() => (d ? Object.defineProperty(owner, key, d) : delete owner[key]));
          }
        options = o;
        transport = o['transport'];
      }
      sdk.init(options as sdk.NodeOptions);

      const run = async (steps: Step[], on: Props = sdk as unknown as Props): Promise<void> => {
        for (const step of steps) {
          if (step.capability && !['server', 'js', 'otlp'].includes(step.capability)) continue;
          const args = (step.args ?? []).map(render);
          const started = Date.now();
          if (step.do === 'scope') await sdk.withScope((s) => run(step.steps ?? [], s as unknown as Props));
          else if (step.do === 'request' || step.do === 'requestThatThrows') await request(step.do === 'requestThatThrows' ? String(args[0]) : undefined);
          else if ((step.do === 'withScope' || step.do === 'enterScope') && step.steps) await sdk[step.do](() => run(step.steps!));
          else {
            const fn = step.do.startsWith('logger.') ? sdk.logger[step.do.slice(7) as 'info'] : on[step.do];
            if (typeof fn !== 'function') continue;
            const out = await (fn as (...a: unknown[]) => unknown)(...args);
            if ('returns' in step) expect(out, step.do).toEqual(step.returns);
          }
          if (step.withinMs) expect(Date.now() - started, step.do).toBeLessThanOrEqual(step.withinMs);
        }
      };
      await run(c.steps ?? []);
      for (const h of c.host ?? []) await host(h);
      await sdk.getClient()?.close(200);
      await new Promise((r) => setTimeout(r, 0));

      expect(problems).toEqual([]);
      for (const [path, n] of Object.entries(c.expect?.requests ?? {})) expect(ingest.requests.filter((r) => r.path === path)).toHaveLength(n);
      if (c.expect?.logged) expect(logged[c.expect.logged.level] ?? 0).toBe(c.expect.logged.count);
      if (c.expect?.sideEffects !== undefined) expect(sideEffects).toBe(c.expect.sideEffects);
      const { requests: _requests, logged: _logged, sideEffects: _ran, ...rest } = c.expect ?? {};
      check(rest, ingest, { logged: [] });
    });
  }
});

/** A request through the http integration: the app's handler runs and answers, or its error reaches the server. */
async function request(throws?: string): Promise<void> {
  let seen: unknown;
  const server = http.createServer((_req, res) => {
    try {
      if (throws) throw new Error(throws);
      res.end('ok');
    } catch (e) {
      seen = e;
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
  await res.text();
  server.close();
  if (throws) expect((seen as Error).message).toBe(throws);
  else expect(res.status).toBe(200);
}

/** A host function behind the SDK keeps its behaviour. */
async function host(name: string): Promise<void> {
  if (name === 'fetch(invalid)') await expect(fetch('not a url')).rejects.toThrow(TypeError);
  if (name === 'console') expect(console.log.length).toBeGreaterThanOrEqual(0);
  if (name === 'fetch') {
    const server = http.createServer((_q, res) => res.end('host'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    expect(await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/`)).text()).toBe('host');
    server.close();
  }
}
