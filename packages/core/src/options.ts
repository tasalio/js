import type { Log, Logger } from './log';
import { isObj, type Props } from './util';

/** Augment this to type `track()`: `declare module '@tasalio/browser' { interface TasalioEvents { signed_up: { plan: string } } }`. */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface TasalioEvents {}

export type EventName = keyof TasalioEvents extends never ? string : Extract<keyof TasalioEvents, string>;
export type EventProps<N> = N extends keyof TasalioEvents ? TasalioEvents[N] : Props;

export type Hook<T = Props> = (record: T) => T | null | undefined;

export interface Breadcrumb {
  category?: string;
  message?: string;
  level?: 'debug' | 'info' | 'warning' | 'error' | 'fatal';
  type?: string;
  data?: Props;
  timestamp?: string;
}

export interface Integration {
  name: string;
  setup(client: never): void | (() => void);
}

export type Pattern = string | RegExp;

export interface CommonOptions {
  /** Client runtimes take the public key `tsl_pk_…`; backend runtimes the secret key `tsl_sk_…`. `TASALIO_KEY`. */
  key?: string;
  /** Ingest address, or a first-party proxy path such as `/t`. `TASALIO_HOST`. */
  host?: string;
  /** `false` makes the SDK inert without a word. `TASALIO_ENABLED`. */
  enabled?: boolean;
  /** Logs every drop, hold and response. `TASALIO_DEBUG`. */
  debug?: boolean;
  /** Detected from the platform when unset. `TASALIO_RELEASE`. */
  release?: string;
  /** `TASALIO_ENVIRONMENT`. Default `production`. */
  environment?: string;
  errors?: boolean;
  events?: boolean;
  /** Random per occurrence. Default 1. */
  errorSampleRate?: number;
  /** Deterministic per person. Default 1. */
  eventSampleRate?: number;
  /** Respects a parent's decision. Default 1. `TASALIO_TRACES_SAMPLE_RATE`. */
  tracesSampleRate?: number;
  /** Records that trigger a send. Default 20 in the browser, 100 on a server. */
  flushAt?: number;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  requestTimeoutMs?: number;
  /** The whole budget of `close()`. Default 2000. */
  shutdownTimeoutMs?: number;
  sendDefaultPii?: boolean;
  /** Added to the built-in list of keys whose values become `[Filtered]`. */
  redactedKeys?: string[];
  /** Substrings or patterns matched against an error's type and message. */
  ignoreErrors?: Pattern[];
  beforeSend?: Hook;
  beforeTrack?: Hook;
  beforeBreadcrumb?: Hook<Breadcrumb>;
  integrations?: Integration[];
  /** `false` drops every default integration. */
  defaultIntegrations?: boolean;
  /** Hosts that receive `traceparent` and `baggage`. */
  tracePropagationTargets?: Pattern[];
  /** Where the SDK writes its own messages. Default: the console. */
  logger?: Logger;
  /** A `fetch`-compatible function used for every request to ingest. */
  transport?: (url: string, init: RequestInit) => Promise<Response>;
}

type Kind = 'b' | 'n' | 'r' | 's' | 'f' | 'a' | 'o' | 'x';

export const COMMON: Record<string, Kind> = {
  key: 's', host: 's', enabled: 'b', debug: 'b', release: 's', environment: 's', service: 's',
  errors: 'b', events: 'b', logs: 'b', traces: 'b',
  errorSampleRate: 'r', eventSampleRate: 'r', tracesSampleRate: 'r',
  flushAt: 'n', flushIntervalMs: 'n', maxQueueSize: 'n', requestTimeoutMs: 'n', shutdownTimeoutMs: 'n',
  sendDefaultPii: 'b', redactedKeys: 'a', ignoreErrors: 'a',
  beforeSend: 'f', beforeTrack: 'f', beforeBreadcrumb: 'f', beforeSendLog: 'f', beforeSendSpan: 'f',
  integrations: 'a', defaultIntegrations: 'b', tracePropagationTargets: 'a', logger: 'o', transport: 'f',
};

const ok = (kind: Kind, v: unknown): boolean =>
  kind === 'x' ||
  (kind === 'a' ? Array.isArray(v) : kind === 'o' ? isObj(v) : kind === 'r' ? typeof v === 'number' && v >= 0 && v <= 1 : kind === 'n' ? typeof v === 'number' && v >= 0 && Number.isFinite(v) : typeof v === { b: 'boolean', s: 'string', f: 'function' }[kind as 'b']);

/**
 * Takes what the app passed, whatever it is (spec section 1): an unknown option is logged and ignored,
 * a wrong type logged and replaced by the default, env vars fill what the code left unset.
 */
export function resolve<T extends Props>(input: unknown, schema: Record<string, Kind>, defaults: T, log: Log): T {
  const out: Props = { ...defaults };
  const given: Props = {};
  if (isObj(input)) {
    for (const key of Object.keys(input)) {
      let v: unknown;
      try {
        v = input[key];
      } catch {
        continue;
      }
      const kind = schema[key];
      if (!kind) log.warn(`unknown option "${key}" was ignored`);
      else if (v === undefined) continue;
      else if (!ok(kind, v)) log.warn(`option "${key}" has the wrong type and was replaced by its default`);
      else given[key] = v;
    }
  }
  Object.assign(out, given);
  out['$given'] = given;
  return out as T;
}

export function patterns(v: unknown, log: Log, name: string): Pattern[] {
  const list = Array.isArray(v) ? v : [];
  const good = list.filter((p): p is Pattern => (typeof p === 'string' && p !== '') || p instanceof RegExp);
  if (good.length !== list.length) log.warn(`option "${name}" holds entries that are neither strings nor patterns; they were ignored`);
  return good;
}

export function matches(list: readonly Pattern[], value: string): boolean {
  return list.some((p) => {
    try {
      return typeof p === 'string' ? value.includes(p) : p.test(value);
    } catch {
      return false;
    }
  });
}
