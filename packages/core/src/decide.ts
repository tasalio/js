import { isObj, str } from './util';

export type Action = 'drop' | 'retry' | 'split' | 'hold' | 'shutdown' | 'degrade';

export interface Decision {
  action: Action;
  /** Seconds; 0 lets the local schedule decide. */
  wait: number;
  code: string;
  categories?: string[];
  billing?: boolean;
}

const MONTHLY_HOLD = 21_600;

/** spec/fixtures/responses.json as a function. */
export function decide(status: number, body: unknown, retryAfter = 0, rateLimitCategories = ''): Decision {
  const b = isObj(body) ? body : {};
  const code = str(b['error'] ?? b['message'] ?? '') || (status ? `http_${status}` : 'network');
  if (status === 0) return { action: 'retry', wait: 0, code };
  if (status < 300) return { action: 'drop', wait: 0, code: 'ok' };
  if (status < 400) return { action: 'shutdown', wait: 0, code: 'redirect' };
  if (status === 400) return { action: /gzip/i.test(code) ? 'degrade' : 'drop', wait: 0, code };
  if (status === 401 || status === 403) return { action: 'shutdown', wait: 0, code };
  if (status === 413) return { action: 'split', wait: 0, code };
  if (status === 429) {
    const billing = /monthly_(error_|replay_)?cap_exceeded$/.test(code);
    const [secs = '', cats = ''] = rateLimitCategories.split(':', 2);
    const named = Number(secs) > 0 ? Number(secs) : retryAfter;
    const categories = cats.split(';').map((c) => c.trim()).filter(Boolean);
    const d: Decision = { action: 'hold', wait: billing ? Math.min(named || MONTHLY_HOLD, MONTHLY_HOLD) : named, code, billing };
    if (categories.length) d.categories = categories;
    return d;
  }
  if (status < 500 && status !== 408) return { action: 'drop', wait: 0, code };
  return { action: 'retry', wait: status === 503 || status === 408 ? retryAfter || 10 : retryAfter, code };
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
