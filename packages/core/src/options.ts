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
  /** Records queued: 1,000 in a client, 10,000 on a server. Logs and spans have a queue of the same size of their own. */
  maxQueueSize?: number;
  /** Bytes queued across every category: 1 MiB in a client, 16 MiB on a server. */
  maxQueueBytes?: number;
  /** Records in one request: 100 in a browser, 50 on mobile, 1,000 on a server. Halved after a timeout, down to 1. */
  maxBatchSize?: number;
  requestTimeoutMs?: number;
  /** The whole budget of `close()`. Default 2000. */
  shutdownTimeoutMs?: number;
  /** Occurrences of one error shape sent a minute, whoever it happens to. Default 100. */
  maxErrorsPerMinute?: number;
  sendDefaultPii?: boolean;
  /** Added to the built-in list of keys whose values become `[Filtered]`: words, or a pattern matched anywhere in the key. */
  redactedKeys?: (string | RegExp)[];
  /** Literal values, of 8 bytes or more, that become `[Filtered]` wherever they appear. The SDK's own key always is one. */
  redactValues?: string[];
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

/** Options with no default, or whose kind the default does not show; the rest take the kind of their default. */
export const COMMON: Record<string, Kind> = {
  debug: 'b', release: 's', service: 's', sendDefaultPii: 'b', errorSampleRate: 'r', eventSampleRate: 'r', tracesSampleRate: 'r',
  beforeSend: 'f', beforeTrack: 'f', beforeBreadcrumb: 'f', beforeSendLog: 'f', beforeSendSpan: 'f', logger: 'o', transport: 'f',
};
const KINDS: Record<string, Kind> = { boolean: 'b', number: 'n', string: 's', object: 'a' };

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
      const kind = schema[key] ?? KINDS[typeof defaults[key]];
      if (!kind) log.warn(`unknown option "${key}" ignored`);
      else if (v === undefined) continue;
      else if (!ok(kind, v)) log.warn(`option "${key}" has the wrong type; default used`);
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
  if (good.length !== list.length) log.warn(`option "${name}": entries that are not strings or patterns ignored`);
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
