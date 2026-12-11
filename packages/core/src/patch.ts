import { mergeBaggage } from './trace';

/**
 * One wrapper each around fetch, XMLHttpRequest and the history API, shared by every integration.
 * A wrapper calls the original with the original arguments and returns what it returned (spec section 21).
 */
export interface Outgoing {
  method: string;
  url: string;
}
export type RequestHook = (req: Outgoing) => { headers?: Record<string, string>; done?: (status: number, ms: number) => void } | void;

const requestHooks: RequestHook[] = [];
const navigateHooks: Array<() => void> = [];
const consoleHooks: Array<(level: string, args: unknown[]) => void> = [];
let patched = false;
let historyPatched = false;
let consolePatched = false;

const each = <A extends unknown[]>(hooks: Array<(...a: A) => void>, ...a: A) => {
  for (const fn of hooks.slice()) {
    try {
      fn(...a);
    } catch {
      // one hook never stops the others, nor what it watches
    }
  }
};

const G = globalThis as unknown as Record<string, unknown>;
const isNative = (f: unknown): boolean => typeof f === 'function' && /\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(f));

/**
 * The platform's own `name`, from before zone.js wrapped it, so the SDK's timers, observers and sends
 * never start Angular change detection.
 */
export const unzoned = <T>(name: string): T => (G[`__zone_symbol__${name}`] ?? G[name]) as T;

/** The browser's own `fetch`, past a wrapper an ad blocker or the app put on it (one that adds headers forces a preflight). */
export function nativeFetch(): typeof fetch {
  const own = unzoned<typeof fetch>('fetch');
  if (isNative(own) || typeof document === 'undefined') return own.bind(globalThis);
  try {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    document.documentElement.append(frame);
    const fn = (frame.contentWindow as unknown as Record<string, unknown> | null)?.['fetch'];
    frame.remove();
    if (isNative(fn)) return (fn as typeof fetch).bind(globalThis);
  } catch {
    // no DOM to borrow from: the page's fetch it is
  }
  return own.bind(globalThis);
}

function run(req: Outgoing): { headers: Record<string, string>; done: Array<(status: number, ms: number) => void> } {
  const headers: Record<string, string> = {};
  const done: Array<(status: number, ms: number) => void> = [];
  for (const hook of requestHooks) {
    try {
      const r = hook(req);
      if (r?.headers) Object.assign(headers, r.headers);
      if (r?.done) done.push(r.done);
    } catch {
      // a hook never stands between the app and its request
    }
  }
  return { headers, done };
}

const finish = (done: Array<(status: number, ms: number) => void>, status: number, started: number) => {
  for (const fn of done) {
    try {
      fn(status, Date.now() - started);
    } catch {
      // as above
    }
  }
};

function patch(): void {
  if (patched) return;
  patched = true;
  const original = window.fetch;
  // A polyfill over XMLHttpRequest (React Native's) is covered by the XMLHttpRequest wrapper below.
  if (typeof original === 'function' && !(original as { polyfill?: boolean }).polyfill) {
    try {
      window.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
        let extra: ReturnType<typeof run> | undefined;
        let next = init;
        try {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          extra = run({ method: (init?.method ?? (input as Request).method ?? 'GET').toUpperCase(), url });
          if (Object.keys(extra.headers).length) {
            const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
            const own = headers.has('traceparent');
            for (const [k, v] of Object.entries(extra.headers)) {
              if (k === 'baggage') headers.set(k, mergeBaggage(headers.get(k), v));
              else if (!own) headers.set(k, v);
            }
            next = { ...init, headers };
          }
        } catch {
          next = init;
        }
        const started = Date.now();
        // eslint-disable-next-line prefer-rest-params
        const p = next === init ? original.apply(this as never, arguments as never) : original.call(this as never, input as never, next);
        if (extra?.done.length && p && typeof p.then === 'function') {
          p.then(
            (res: Response) => finish(extra.done, res.status, started),
            () => finish(extra.done, 0, started),
          );
        }
        return p;
      } as typeof fetch;
    } catch {
      // a frozen fetch stays as it is
    }
  }
  const proto = typeof XMLHttpRequest === 'function' ? XMLHttpRequest.prototype : undefined;
  if (!proto || typeof proto.open !== 'function' || typeof proto.send !== 'function') return;
  const open = proto.open;
  const send = proto.send;
  const setHeader = proto.setRequestHeader;
  const info = new WeakMap<XMLHttpRequest, Outgoing>();
  // Requests whose app set its own traceparent: a second one would merge into an invalid header.
  const traced = new WeakSet<XMLHttpRequest>();
  // The app's own baggage, set at send merged with the SDK's: XMLHttpRequest joins a header set twice into one list.
  const bags = new WeakMap<XMLHttpRequest, string>();
  try {
    proto.open = function (this: XMLHttpRequest, method: string, url: string | URL) {
      try {
        info.set(this, { method: String(method).toUpperCase(), url: String(url) });
        traced.delete(this);
        bags.delete(this);
      } catch {
        // unreadable arguments are the platform's to refuse
      }
      // eslint-disable-next-line prefer-rest-params
      return open.apply(this, arguments as never);
    } as typeof proto.open;
    if (typeof setHeader === 'function')
      proto.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
        try {
          const n = String(name).toLowerCase();
          if (n === 'traceparent') traced.add(this);
          if (n === 'baggage' && this.readyState === 1 && info.has(this)) return void bags.set(this, bags.has(this) ? `${bags.get(this)},${value}` : String(value));
        } catch {
          // an unreadable name is the platform's to refuse
        }
        // eslint-disable-next-line prefer-rest-params
        return setHeader.apply(this, arguments as never);
      };
    proto.send = function (this: XMLHttpRequest) {
      const req = info.get(this);
      if (req) {
        try {
          const { headers, done } = run(req);
          const app = bags.get(this);
          const bag = headers['baggage'] === undefined ? app : mergeBaggage(app, headers['baggage']);
          delete headers['baggage'];
          if (bag !== undefined) setHeader.call(this, 'baggage', bag);
          for (const [k, v] of Object.entries(headers)) if (!traced.has(this)) setHeader.call(this, k, v);
          const started = Date.now();
          if (done.length) this.addEventListener('loadend', () => finish(done, this.status, started));
        } catch {
          // send goes on untouched
        }
      }
      // eslint-disable-next-line prefer-rest-params
      return send.apply(this, arguments as never);
    };
  } catch {
    // a frozen XMLHttpRequest stays as it is
  }
}

export function onRequest(hook: RequestHook): () => void {
  requestHooks.push(hook);
  patch();
  return () => void requestHooks.splice(requestHooks.indexOf(hook) >>> 0, 1);
}

/** Calls `fn` after every pushState, replaceState and popstate. */
export function onNavigate(fn: () => void): () => void {
  navigateHooks.push(fn);
  const fire = () => each(navigateHooks);
  if (!historyPatched) {
    historyPatched = true;
    for (const name of ['pushState', 'replaceState'] as const) {
      const original = history[name];
      if (typeof original !== 'function') continue;
      try {
        history[name] = function (this: History) {
          // eslint-disable-next-line prefer-rest-params
          const out = original.apply(this, arguments as never);
          fire();
          return out;
        };
      } catch {
        // a frozen history keeps popstate only
      }
    }
    addEventListener('popstate', fire);
  }
  return () => void navigateHooks.splice(navigateHooks.indexOf(fn) >>> 0, 1);
}

/**
 * Calls `fn` with each console line. The wrapper stays for the page's life and is never put back, so a
 * wrapper another tool added after ours keeps working; with no hooks left it only passes through.
 */
export function onConsole(fn: (level: string, args: unknown[]) => void): () => void {
  consoleHooks.push(fn);
  if (!consolePatched && typeof console === 'object') {
    consolePatched = true;
    for (const level of ['debug', 'info', 'log', 'warn', 'error'] as const) {
      const original = console[level];
      if (typeof original !== 'function') continue;
      try {
        console[level] = function (this: unknown, ...args: unknown[]) {
          each(consoleHooks, level, args);
          return original.apply(this, args);
        };
      } catch {
        // a frozen console stays as it is
      }
    }
  }
  return () => void consoleHooks.splice(consoleHooks.indexOf(fn) >>> 0, 1);
}
