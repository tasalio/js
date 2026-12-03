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
let patched = false;
let historyPatched = false;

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
  if (typeof original === 'function') {
    try {
      window.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
        let extra: ReturnType<typeof run> | undefined;
        let next = init;
        try {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          extra = run({ method: (init?.method ?? (input as Request).method ?? 'GET').toUpperCase(), url });
          if (Object.keys(extra.headers).length) {
            const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
            for (const [k, v] of Object.entries(extra.headers)) headers.set(k, k === 'baggage' && headers.get(k) ? `${headers.get(k)},${v}` : v);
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
  if (!proto) return;
  const open = proto.open;
  const send = proto.send;
  const info = new WeakMap<XMLHttpRequest, Outgoing>();
  try {
    proto.open = function (this: XMLHttpRequest, method: string, url: string | URL) {
      try {
        info.set(this, { method: String(method).toUpperCase(), url: String(url) });
      } catch {
        // unreadable arguments are the platform's to refuse
      }
      // eslint-disable-next-line prefer-rest-params
      return open.apply(this, arguments as never);
    } as typeof proto.open;
    proto.send = function (this: XMLHttpRequest) {
      const req = info.get(this);
      if (req) {
        try {
          const { headers, done } = run(req);
          for (const [k, v] of Object.entries(headers)) this.setRequestHeader(k, v);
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
  const fire = () => navigateHooks.slice().forEach((f) => f());
  if (!historyPatched) {
    historyPatched = true;
    for (const name of ['pushState', 'replaceState'] as const) {
      const original = history[name];
      try {
        history[name] = function (this: History) {
          // eslint-disable-next-line prefer-rest-params
          const out = original.apply(this, arguments as never);
          try {
            fire();
          } catch {
            // listeners never break navigation
          }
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
