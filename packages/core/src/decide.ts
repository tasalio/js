import { isObj, str } from './util';

export type Action = 'drop' | 'retry' | 'split' | 'hold' | 'shutdown' | 'degrade';

export interface Decision {
  action: Action;
  /** Seconds; 0 lets the local schedule decide. */
  wait: number;
  code: string;
  categories?: string[];
  billing?: boolean;
  /** Not ingest's answer but a captive portal's or a proxy's page: keep the queue until the network changes (spec section 15.1). */
  network?: boolean;
  /** No header set `wait`, so an explicit flush lifts it (spec section 16.2). */
  local?: boolean;
}

const MONTHLY_HOLD = 21_600;
const MAX_HOLD = 3600;

export interface From {
  /** A client runtime, where a redirect is a captive portal rather than a misconfigured endpoint. */
  client?: boolean;
  /** The response's Content-Type is text/html. */
  html?: boolean;
}

/** spec/fixtures/responses.json as a function. */
export function decide(status: number, body: unknown, retryAfter = 0, rateLimitCategories = '', from: From = {}): Decision {
  const b = isObj(body) ? body : {};
  const code = str(b['error'] ?? b['message'] ?? '') || (status ? `http_${status}` : 'network');
  if (status === 0) return { action: 'retry', wait: 0, code };
  const redirect = status >= 300 && status < 400;
  // A backend is pointed at a wrong address whatever the redirect's body says; a client is more likely behind a portal.
  if (redirect && !from.client) return { action: 'shutdown', wait: 0, code: 'redirect' };
  if (from.html || redirect) return { action: 'retry', wait: 0, code: 'portal', network: true };
  if (status < 300) return { action: 'drop', wait: 0, code: 'ok' };
  if (status === 400) return { action: /gzip/i.test(code) ? 'degrade' : 'drop', wait: 0, code };
  // Only ingest's own envelope stops sending: a proxy's 403 is not about the key.
  if (status === 401 || status === 403) return b['error'] || b['message'] ? { action: 'shutdown', wait: 0, code } : { action: 'retry', wait: 0, code, network: true };
  if (status === 413) return { action: 'split', wait: 0, code };
  if (status === 429) {
    const billing = /monthly_(error_|replay_)?cap_exceeded$/.test(code);
    const [secs = '', cats = ''] = rateLimitCategories.split(':', 2);
    const named = Number(secs) > 0 ? Number(secs) : retryAfter;
    const wait = Math.min(named, MAX_HOLD);
    const categories = cats.split(';').map((c) => c.trim()).filter(Boolean);
    const d: Decision = { action: 'hold', wait: billing ? Math.min(named || MONTHLY_HOLD, MONTHLY_HOLD) : wait, code, billing };
    if (categories.length) d.categories = categories;
    return d;
  }
  if (status < 500 && status !== 408) return { action: 'drop', wait: 0, code };
  // A proxy that gave up on the upload fails the same way a second later: ingest's own 503 asks for 10 s.
  return { action: 'retry', wait: Math.min(retryAfter || (status === 408 || status === 503 ? 10 : 0), MAX_HOLD), code, local: !retryAfter };
}

/** A hold covers the endpoint's own categories, narrowed (never widened) by the server's list. */
export function held(own: readonly string[], named?: readonly string[]): string[] {
  const narrowed = named ? own.filter((c) => named.includes(c)) : [];
  return narrowed.length ? narrowed : [...own];
}

/** `Retry-After` as delta-seconds or an HTTP-date; 0 when absent or unreadable. */
export function retryAfter(header: string | null | undefined, at = Date.now()): number {
  if (!header || !header.trim()) return 0;
  const n = Number(header);
  if (Number.isFinite(n)) return Math.max(0, n);
  const t = Date.parse(header);
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - at) / 1000)) : 0;
}
