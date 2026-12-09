import dc from 'node:diagnostics_channel';
import { afterEach, describe, expect, it } from 'vitest';
import * as sdk from '../packages/node/src/index';
import spec from '../packages/node/tasalio-spec.json';
import { check, Ingest, options, run, scenarios, type Call, type Props } from './runner';

const skip: Record<string, string> = spec.skipped;

describe('node fixtures', () => {
  afterEach(async () => {
    await sdk.getClient()?.close(0);
    delete (globalThis as { __tasalio_node__?: unknown }).__tasalio_node__;
  });

  for (const s of scenarios(['common', 'server', 'otlp', 'heartbeats', 'config'])) {
    const test = skip[s.name] ? it.skip : it;
    test(s.name, async () => {
      const ingest = new Ingest(s.respond, { body: s.config, status: s.configStatus, lib: 'tasalio-node' });
      const logged: string[] = [];
      const logger = { debug: () => logged.push('debug'), info: () => logged.push('info'), warn: () => logged.push('warn'), error: () => logged.push('error') };
      const base = { key: 'tsl_sk_test', host: 'https://ingest.test', transport: ingest.transport, logger, processHandlers: false, contextLines: 0 };
      const names = Array.isArray(s.clients) ? (s.clients as string[]) : ['default'];
      sdk.init({ ...base, ...options(s.options) } as sdk.NodeOptions);
      const clients: Record<string, ReturnType<typeof sdk.createClient>> = {};
      for (const [i, name] of names.entries()) clients[name] = i === 0 ? { ...sdk, client: sdk.getClient()! } : sdk.createClient({ ...base, key: `tsl_sk_${name}`, ...options(s.options) } as sdk.NodeOptions);
      await Promise.all(Object.values(clients).map((c) => c.client.ready));
      const call: Call = (step, nested) => {
        const a = step.args ?? [];
        const c = clients[step.client ?? names[0]!]!;
        switch (step.do) {
          case 'withScope':
          case 'enterScope':
          case 'startSpan':
            return step.do === 'startSpan' ? c.startSpan(String(a[0]), () => nested(step.steps ?? [])) : c[step.do](() => nested(step.steps ?? []));
          case 'withHeartbeat':
            return c.withHeartbeat(String(a[0]), () => nested(step.steps ?? []));
          case 'request': {
            const r = a[0] as { method: string; route: string; path: string; headers?: Record<string, string>; status?: number };
            return c.client.request({ method: r.method, url: r.path, headers: (n) => r.headers?.[n] }, async (finish) => {
              c.client.scope().route = r.route;
              await nested(step.steps ?? []);
              finish(r.status ?? 200);
            });
          }
          case 'hostFetch': {
            // Node's fetch announces each request on undici's diagnostics channels; this is that contract.
            const url = new URL(String(a[0]));
            const request = { origin: url.origin, path: url.pathname + url.search, method: 'GET', headers: [] as string[], addHeader: (k: string, v: string) => request.headers.push(k, v) };
            dc.channel('undici:request:create').publish({ request });
            const headers = new Headers();
            for (let i = 0; i < request.headers.length; i += 2) headers.append(request.headers[i]!, request.headers[i + 1]!);
            ingest.hostRequests.push({ url: url.href, headers });
            dc.channel('undici:request:headers').publish({ request, response: { statusCode: 200 } });
            return;
          }
          default: {
            if (step.do.startsWith('logger.')) return c.logger[step.do.slice(7) as 'info'](a[0] as string, a[1] as Props);
            const fn = (c as unknown as Record<string, (...x: unknown[]) => unknown>)[step.do];
            if (typeof fn !== 'function') throw new Error(`no ${step.do} in @tasalio/node`);
            return fn(...a);
          }
        }
      };
      await run(s.steps, call);
      check(s.expect ?? {}, ingest, { logged });
      for (const r of ingest.requests) expect(r.headers.get('user-agent'), r.path).toBe(`tasalio-node/${sdk.VERSION}`);
      for (const r of ingest.requests.filter((r) => !r.path.startsWith('/v1/check-ins/'))) expect([r.headers.get('authorization'), r.query.size], r.path).toEqual([expect.stringMatching(/^Bearer tsl_sk_/), 0]);
      for (const c of Object.values(clients)) if (c.client !== sdk.getClient()) await c.client.close(0);
    });
  }
});
