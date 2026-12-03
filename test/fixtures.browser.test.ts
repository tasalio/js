import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import * as sdk from '../packages/browser/src/index';
import { replay } from '../packages/browser/src/replay';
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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  });
  afterEach(async () => {
    clearInterval(tick);
    tick = undefined;
    await sdk.getClient()?.close(0);
    vi.useRealTimers();
    wipe();
  });

  for (const s of scenarios(['common', 'browser', 'consent', 'replay', 'config'])) {
    const test = skip[s.name] ? it.skip : it;
    test(s.name, async () => {
      const ingest = new Ingest(s.respond, { body: s.config, status: s.configStatus, lib: 'tasalio-browser' });
      const logged: string[] = [];
      const logger = { debug: () => logged.push('debug'), warn: () => logged.push('warn'), error: () => logged.push('error'), info: () => logged.push('info'), log: () => logged.push('info') };
      const o = options(s.options);
      const integrations = 'replay' in o ? [replay(o['replay'] as Props)] : [];
      delete o['replay'];
      const c = sdk.createClient({ key: 'tsl_pk_test', host: 'https://ingest.test', transport: ingest.transport, logger, integrations, filterBots: false, ...o } as sdk.BrowserOptions);
      await c.ready;
      await vi.advanceTimersByTimeAsync(0);
      const call: Call = (step, nested) => {
        const a = step.args ?? [];
        switch (step.do) {
          case 'withScope':
            return sdk.withScope(() => nested(step.steps ?? []));
          case 'advance':
            return vi.advanceTimersByTimeAsync(Number(a[0]));
          case 'interact':
            return interact();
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
      await run(s.steps, call);
      check(s.expect ?? {}, ingest, { logged, storage });
    });
  }
});
