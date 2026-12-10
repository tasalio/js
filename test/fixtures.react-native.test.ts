import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sdk from '../packages/react-native/src/client';
import type { Integration } from '../packages/core/src/options';
import { VERSION } from '../packages/react-native/src/version';
import spec from '../packages/react-native/tasalio-spec.json';
import { check, Ingest, options, run, scenarios, type Call, type Props, type Step } from './runner';

const skip: Record<string, string> = spec.skipped;

/** AsyncStorage as a map, so a scenario can check what was stored. */
const disk = new Map<string, string>();
const storage = {
  getItem: async (k: string) => disk.get(k) ?? null,
  setItem: async (k: string, v: string) => void disk.set(k, v),
  removeItem: async (k: string) => void disk.delete(k),
};
/** Storage a phone woken before its first unlock hands out: every read fails. */
const locked = { ...storage, getItem: async (): Promise<string | null> => Promise.reject(new Error('locked')) };
const has = (steps: Step[], name: string): boolean => steps.some((s) => s.do === name || has(s.steps ?? [], name));

describe('react-native fixtures', () => {
  afterEach(async () => {
    vi.useRealTimers();
    await sdk.getClient()?.close(0);
    delete (globalThis as { __tasalio_rn__?: unknown }).__tasalio_rn__;
    disk.clear();
  });

  for (const s of scenarios(['common', 'browser', 'consent', 'config', 'mobile'])) {
    const test = skip[s.name] ? it.skip : it;
    test(s.name, async () => {
      if (has(s.steps, 'advance')) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
      const ingest = new Ingest(s.respond, { body: s.config, status: s.configStatus, lib: 'tasalio-react-native' });
      const logged: string[] = [];
      const logger = { debug: () => logged.push('debug'), info: () => logged.push('info'), warn: () => logged.push('warn'), error: () => logged.push('error') };
      const boot = (info: Props = {}, disk = storage, defaults: Integration[] = []) => sdk.start({ key: 'tsl_pk_test', host: 'https://ingest.test', transport: ingest.transport, logger, ...options(s.options, sdk) }, disk, { $os: 'iOS', ...info }, defaults).ready;
      if (s.steps[0]?.do !== 'launch') await boot();
      const call: Call = async (step, nested) => {
        const a = step.args ?? [];
        if (step.do === 'withScope') return sdk.withScope(() => nested(step.steps ?? []));
        if (step.do === 'advance') return vi.advanceTimersByTimeAsync(Number(a[0]));
        if (step.do === 'openDeepLink') return sdk.deepLink(String(a[0]));
        if (step.do === 'launch') {
          // A cold start: the app before it closed, as it does in the background, and what it stored is what the next one reads.
          const { version, build, storage: kind = 'kept' } = a[0] as { version: string; build: string; storage?: 'kept' | 'fresh' | 'unreadable' };
          await sdk.getClient()?.close();
          delete (globalThis as { __tasalio_rn__?: unknown }).__tasalio_rn__;
          if (kind === 'fresh') disk.clear();
          return boot({ $app_version: version, $app_build: build }, kind === 'unreadable' ? locked : storage, [sdk.launches()]);
        }
        const fn = (sdk as unknown as Record<string, (...x: unknown[]) => unknown>)[step.do];
        if (typeof fn !== 'function') throw new Error(`no ${step.do} in @tasalio/react-native`);
        return fn(...a);
      };
      await run(s.steps, call, { key: 'tsl_pk_test' });
      check(s.expect ?? {}, ingest, { logged, key: 'tsl_pk_test', storage: () => ({ empty: !disk.size, cookies: {}, local: Object.fromEntries(disk), session: {} }) });
      for (const r of ingest.requests) expect(r.headers.get('user-agent'), r.path).toBe(`tasalio-react-native/${VERSION}`);
    });
  }
});
