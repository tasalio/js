import { spawn } from 'node:child_process';
import dc from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sdk from '../packages/node/src/index';
import privacy from '../spec/fixtures/privacy.json';
import spec from '../packages/node/tasalio-spec.json';
import { check, Ingest, options, pattern, run, scenarios, type Call, type Props, type Scenario, type Step } from './runner';

const skip: Record<string, string> = spec.skipped;
const has = (steps: Step[], names: string[]): boolean => steps.some((s) => names.includes(s.do) || has(s.steps ?? [], names));
const WINDOWS = 'Windows has no POSIX signals: process.kill ends the process outright and SIGINT comes only from a console Ctrl+C, so no handler sees a signal sent from outside';
const notApplicable = (s: Scenario): string | undefined => skip[s.name] ?? (process.platform === 'win32' && has(s.steps, ['signal']) ? WINDOWS : undefined);

/**
 * A scenario that ends the process runs in one of its own, against the built package and an ingest on a real
 * socket: what it sent, and the code it exited with.
 */
async function inProcess(s: Scenario, ingest: Ingest): Promise<number> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (b: Buffer) => chunks.push(b)).on('end', async () => {
      const answer = await ingest.transport(`http://ingest.test${req.url}`, { headers: req.headers as Record<string, string>, body: Buffer.concat(chunks) });
      res.writeHead(answer.status, { 'content-type': 'application/json' }).end(await answer.text());
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'tsl-fixture-'));
  mkdirSync(join(dir, 'node_modules/@tasalio'), { recursive: true });
  symlinkSync(join(import.meta.dirname, '../packages/node'), join(dir, 'node_modules/@tasalio/node'), 'junction');
  writeFileSync(
    join(dir, 'app.mjs'),
    `import * as sdk from '@tasalio/node';
sdk.init({ key: 'tsl_sk_test', host: 'http://127.0.0.1:${(server.address() as AddressInfo).port}', sourceContextLines: 0, ...${JSON.stringify(options(s.options))} });
const run = (steps) => {
  for (const step of steps) {
    if (step.do === 'repeat') for (let i = 0; i < step.args[0]; i++) run(step.steps);
    else if (step.do === 'crash') throw new Error(step.args[0]);
    else if (step.do === 'signal') process.kill(process.pid, step.args[0]);
    else sdk[step.do](...(step.args ?? []));
  }
};
setTimeout(() => {}, 10_000);
run(${JSON.stringify(s.steps)});
`,
  );
  const child = spawn(process.execPath, ['app.mjs'], { cwd: dir, env: { ...process.env, NODE_OPTIONS: '' }, stdio: 'ignore' });
  const code = await new Promise<number>((r) => child.on('exit', (code, signal) => r(signal ? 128 + constants.signals[signal] : (code ?? -1))));
  server.closeAllConnections();
  server.close();
  return code;
}

describe('privacy.json request headers', () => {
  for (const c of (privacy.cases as Props[]).filter((c) => c['kind'] === 'headers'))
    it(String(c['name']), () => {
      const { client } = sdk.createClient({ key: 'tsl_sk_test', transport: new Ingest().transport, sendDefaultPii: c['sendDefaultPii'] as boolean, redactedKeys: ((c['redactedKeys'] as unknown[]) ?? []).map(pattern) as string[] });
      expect(client.headers(Object.entries(c['in'] as Props))).toEqual(c['out']);
    });
});

describe('node fixtures', () => {
  const env = { ...process.env };
  afterEach(async () => {
    vi.useRealTimers();
    await sdk.getClient()?.close(0);
    delete (globalThis as { __tasalio_node__?: unknown }).__tasalio_node__;
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
  });

  for (const s of scenarios(['common', 'server', 'otlp', 'heartbeats', 'scheduler', 'config'])) {
    (notApplicable(s) ? it.skip : it)(s.name, async () => {
      const ingest = new Ingest(s.respond, { body: s.config, status: s.configStatus, lib: 'tasalio-node' });
      if (has(s.steps, ['signal', 'crash'])) return check(s.expect ?? {}, ingest, { logged: [], exitCode: await inProcess(s, ingest) });
      // heartbeats.json, and a scenario that moves the clock, run on the runner's clock: retry waits, held answers and startHeartbeat's timer.
      const fake = s.ordered || has(s.steps, ['advance']);
      if (fake) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
      const logged: string[] = [];
      const logger = { debug: () => logged.push('debug'), info: () => logged.push('info'), warn: () => logged.push('warn'), error: () => logged.push('error') };
      const base: Props = { key: 'tsl_sk_test', host: 'https://ingest.test', transport: ingest.transport, logger, processHandlers: false, sourceContextLines: 0 };
      // The language logger the SDK hooks is the console; a chatty HTTP client writes a line there for every request.
      if (s.options?.['logger'] === 'hooked') Object.assign(base, { logger: undefined, captureConsole: true, debug: true });
      if (s.options?.['$runtime'] === 'chattyHttp') base['transport'] = (url: string, init: RequestInit) => (console.debug(`http client: ${init.method ?? 'GET'} ${url}`), ingest.transport(url, init));
      Object.assign(process.env, s.options?.['$env']);
      const given = options(s.options, sdk);
      if (given['logger'] === 'hooked') delete given['logger'];
      const key = String(given['key'] ?? base['key']);
      const names = Array.isArray(s.clients) ? (s.clients as string[]) : ['default'];
      let beat: sdk.Heartbeat | undefined;
      /** Under the fake clock an awaited send needs the clock moved for its waits to pass. */
      const settle = async <T>(p: Promise<T>): Promise<T> => {
        let done = false;
        void p.finally(() => (done = true)).catch(() => {});
        // A send that needs no wait settles at once, so the clock moves only as far as the scenario says. It moves
        // only while the ingest is idle: reading a body takes real time, which must not run out a request's deadline.
        for (let step = 0; fake && !done; step = 500) await ingest.idle().then(() => vi.advanceTimersByTimeAsync(step));
        return p;
      };
      sdk.init({ ...base, ...given } as sdk.NodeOptions);
      const clients: Record<string, ReturnType<typeof sdk.createClient>> = {};
      for (const [i, name] of names.entries()) clients[name] = i === 0 ? { ...sdk, client: sdk.getClient()! } : sdk.createClient({ ...base, key: `tsl_sk_${name}`, ...given } as sdk.NodeOptions);
      await Promise.all(Object.values(clients).map((c) => c.client.ready));
      const call: Call = (step, nested) => {
        const a = step.args ?? [];
        const c = clients[step.client ?? names[0]!]!;
        switch (step.do) {
          case 'withScope':
          case 'enterScope':
          case 'startSpan':
            return step.do === 'startSpan' ? c.startSpan(String(a[0]), () => nested(step.steps ?? []), a[1] as sdk.SpanOptions) : c[step.do](() => nested(step.steps ?? []));
          case 'withHeartbeat':
            return c.withHeartbeat(String(a[0]), () => nested(step.steps ?? []), a[1] as { monitor?: sdk.MonitorConfig });
          case 'checkIn':
            // As a job makes it: never awaited, since a ping must not make the job wait.
            return void c.checkIn(a[0] as string, a[1] as number, a[2] as sdk.CheckInOptions);
          case 'startHeartbeat':
            return void (beat = c.startHeartbeat(String(a[0]), a[1] as { intervalMs?: number }));
          case 'scheduledJob': {
            const [name, schedule, handle] = a as [string, string | { every: number }, string?];
            let job!: () => unknown;
            const cron = sdk.instrumentCron({ schedule: (_expr: string, fn: () => unknown) => void (job = fn) }, handle ? { [name]: handle } : {});
            // node-cron has no interval schedule: an app writes one as a cron expression, with a seconds field under a minute.
            const { every } = schedule as { every: number };
            const expr = typeof schedule === 'string' ? schedule : every < 60 ? `*/${every} * * * * *` : every % 3600 ? `*/${every / 60} * * * *` : `0 */${every / 3600} * * *`;
            cron.schedule(expr, () => nested(step.steps ?? []), { name } as never);
            return job();
          }
          case 'heartbeat.tick':
            return beat!.tick();
          case 'heartbeat.stop':
            return beat!.stop();
          case 'advance':
            return vi.advanceTimersByTimeAsync(Number(a[0]));
          case 'flush':
          case 'close':
            return settle(c[step.do](...(a as [number?])));
          case 'request': {
            const r = a[0] as { method: string; route: string; path: string; headers?: Record<string, string>; status?: number };
            const all = Object.entries(r.headers ?? {});
            return c.client.request({ method: r.method, url: r.path, headers: (n) => all.find(([k]) => k.toLowerCase() === n)?.[1], all: () => all }, async (finish) => {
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
      await run(s.steps, call, { key });
      check(s.expect ?? {}, ingest, { logged, key, ordered: s.ordered });
      for (const r of ingest.requests) expect(r.headers.get('user-agent'), r.path).toBe(`tasalio-node/${sdk.VERSION}`);
      for (const r of ingest.requests.filter((r) => !r.path.startsWith('/v1/check-ins/'))) expect([r.headers.get('authorization'), r.query.size], r.path).toEqual([expect.stringMatching(/^Bearer tsl_[sp]k_/), 0]);
      for (const c of Object.values(clients)) if (c.client !== sdk.getClient()) await c.client.close(0);
    });
  }
});
