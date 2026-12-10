import { afterEach, describe, expect, it } from 'vitest';
import * as sdk from '../packages/react-native/src/client';
import { VERSION } from '../packages/react-native/src/version';
import spec from '../packages/react-native/tasalio-spec.json';
import { check, Ingest, options, run, scenarios, type Call, type Props } from './runner';

const skip: Record<string, string> = spec.skipped;

/** AsyncStorage as a map, so a scenario can check what was stored. */
const disk = new Map<string, string>();
const storage = {
  getItem: async (k: string) => disk.get(k) ?? null,
  setItem: async (k: string, v: string) => void disk.set(k, v),
  removeItem: async (k: string) => void disk.delete(k),
};

describe('react-native fixtures', () => {
  afterEach(async () => {
    await sdk.getClient()?.close(0);
    delete (globalThis as { __tasalio_rn__?: unknown }).__tasalio_rn__;
    disk.clear();
  });

  for (const s of scenarios(['common', 'browser', 'consent', 'config'])) {
    const test = skip[s.name] ? it.skip : it;
    test(s.name, async () => {
      const ingest = new Ingest(s.respond, { body: s.config, status: s.configStatus, lib: 'tasalio-react-native' });
      const logged: string[] = [];
      const logger = { debug: () => logged.push('debug'), info: () => logged.push('info'), warn: () => logged.push('warn'), error: () => logged.push('error') };
      const c = sdk.start({ key: 'tsl_pk_test', host: 'https://ingest.test', transport: ingest.transport, logger, ...options(s.options, sdk) }, storage, { $os: 'iOS' }, []);
      await c.ready;
      const call: Call = (step, nested) => {
        const a = step.args ?? [];
        if (step.do === 'withScope') return sdk.withScope(() => nested(step.steps ?? []));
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
